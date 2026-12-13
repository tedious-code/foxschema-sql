/**
 * Fox Schema (foxschema)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * Drop order when a removed object still has dependents on tables that stay.
 *
 * The DROP phase runs before the ALTER phase, and the ALTER phase is where a
 * surviving table loses its FK, trigger or column. So a removed parent table,
 * trigger function or type was dropped while something still used it: Oracle
 * ORA-02449, MySQL 3730, PostgreSQL 2BP01 — and on engines whose DDL
 * autocommits, every drop before it stayed applied (2026-12-07 walks).
 */
import { describe, expect, it } from 'vitest';
import { CompareModule } from '../schema-diff/compare.module.js';
import { SqlGeneratorModule } from './sql-generator.module.js';
import { oracleSqlDialect } from '../../providers/oracle/oracle.sql-dialect.js';
import type { TableSchema } from '../../interfaces/index.js';

const gen = new SqlGeneratorModule();

const table = (name: string, cols: string[], extra: Partial<TableSchema> = {}): TableSchema => ({
  name,
  objectType: 'TABLE',
  columns: cols.map((c) => ({ name: c, type: 'integer', nullable: c !== 'id', primaryKey: c === 'id' })),
  indices: [],
  foreignKeys: [],
  primaryKey: { columns: ['id'] },
  ...extra,
});

/** desired → current, as a revert or a destructive deploy sees it. */
async function diff(desired: TableSchema[], current: TableSchema[], dialect: string) {
  const result = await new CompareModule().compare(
    desired,
    current,
    { source: dialect, target: dialect },
    { source: 's', target: 's' }
  );
  return result.tables.filter((t) => t.status !== 'UNCHANGED');
}

const parentAndChild = [
  table('categories', ['id']),
  table('products', ['id', 'category_id'], {
    foreignKeys: [{ name: 'fk_cat', columns: ['category_id'], referencedTable: 'categories', referencedColumns: ['id'] }],
  }),
];
const childOnly = [table('products', ['id', 'category_id'])];

describe('drop order with surviving dependents', () => {
  it.each(['mysql', 'oracle', 'sqlserver', 'postgres', 'db2'])(
    '%s: the FK of a surviving table goes before the parent, once',
    async (dialect) => {
      const steps = gen.generateMigrationPlan(await diff(childOnly, parentAndChild, dialect), dialect, {
        sourceSchema: 's',
        targetSchema: 's',
      });
      const statements = steps.flatMap((s) => s.statements);
      const fkDrops = statements.filter((s) => /FK_CAT/i.test(s) && /DROP/i.test(s));
      expect(fkDrops, statements.join('\n')).toHaveLength(1);
      const dropParent = statements.findIndex((s) => /DROP TABLE[^;]*categories/i.test(s));
      expect(statements.indexOf(fkDrops[0]!)).toBeLessThan(dropParent);
      // Reported under the parent's DROP step: it is what the FK drop is for.
      expect(steps.find((s) => s.statements.includes(fkDrops[0]!))?.action).toBe('DROP');
    }
  );

  it('leaves the FK alone in non-destructive mode, where nothing is dropped', async () => {
    const steps = gen.generateMigrationPlan(await diff(childOnly, parentAndChild, 'postgres'), 'postgres', {
      sourceSchema: 's',
      targetSchema: 's',
      nonDestructive: true,
    });
    expect(steps.flatMap((s) => s.statements).join('\n')).not.toMatch(/DROP/);
  });

  it('writes a removed type after the ALTER that stops using it, in plan and script', async () => {
    const mood = { name: 'mood', objectType: 'TYPE', userType: { metaType: 'E', labels: ['ok'] }, columns: [], indices: [], foreignKeys: [] } as TableSchema;
    const current = [mood, table('person', ['id', 'current_mood'])];
    current[1]!.columns[1]!.type = 'mood';
    const diffs = await diff([table('person', ['id'])], current, 'postgres');
    const mapping = { sourceSchema: 's', targetSchema: 's' };

    const steps = gen.generateMigrationPlan(diffs, 'postgres', mapping);
    expect(steps.map((s) => `${s.action} ${s.objectType}`)).toEqual(['ALTER TABLE', 'DROP TYPE']);

    const script = gen.generateMigrationSql(diffs, 'postgres', mapping);
    expect(script.indexOf('DROP COLUMN')).toBeGreaterThan(-1);
    expect(script.indexOf('DROP COLUMN')).toBeLessThan(script.indexOf('DROP TYPE'));
    expect(script).toContain('DROP REMOVED TYPES AND SEQUENCES');
  });
});

describe('drop order among removed procedural objects', () => {
  const obj = (name: string, objectType: TableSchema['objectType'], definition: string): TableSchema =>
    ({ name, objectType, definition, columns: [], indices: [], foreignKeys: [] }) as TableSchema;

  it('drops triggers, then views (a reader before what it reads), then routines', async () => {
    const current = [
      obj('touch_fn', 'FUNCTION', 'CREATE FUNCTION s.touch_fn() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql'),
      obj('v_base', 'VIEW', 'SELECT 1 AS x'),
      obj('v_top', 'VIEW', 'SELECT x FROM s.v_base'),
      obj('trg_touch', 'TRIGGER', 'CREATE TRIGGER trg_touch BEFORE UPDATE ON s.other FOR EACH ROW EXECUTE FUNCTION s.touch_fn()'),
    ];
    const steps = gen.generateMigrationPlan(await diff([], current, 'postgres'), 'postgres', {
      sourceSchema: 's',
      targetSchema: 's',
    });
    expect(steps.map((s) => s.objectName)).toEqual(['TRG_TOUCH', 'V_TOP', 'V_BASE', 'TOUCH_FN']);
  });
});

describe('Oracle DROP TABLE', () => {
  it('takes the referencing foreign keys with it', () => {
    expect(oracleSqlDialect.dropTableStatement?.('S.T', '23.4')).toBe('DROP TABLE IF EXISTS S.T CASCADE CONSTRAINTS;');
    expect(oracleSqlDialect.dropTableStatement?.('S.T', '19.0')).toContain(
      "EXECUTE IMMEDIATE 'DROP TABLE S.T CASCADE CONSTRAINTS'"
    );
  });
});
