/**
 * Fox Schema (foxschema)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * The migration script must run as a file, not only step by step.
 *
 * The executor sets the schema, opens a transaction and follows the plan's
 * order. The script text did none of the three: a downloaded PostgreSQL
 * migration failed in psql on its first statement (2026-12-28 play-test).
 */
import { describe, expect, it } from 'vitest';
import { CompareModule } from '../schema-diff/compare.module.js';
import { SqlGeneratorModule } from './sql-generator.module.js';
import type { SchemaMapping } from './sql-generator.module.js';
import type { TableSchema } from '../../interfaces/index.js';

const gen = new SqlGeneratorModule();
const mapping: SchemaMapping = { sourceSchema: 'shop_new', targetSchema: 'shop_live' };

const customers = (vip: boolean): TableSchema => ({
  name: 'customers',
  objectType: 'TABLE',
  columns: [
    { name: 'id', type: 'integer', nullable: false, primaryKey: true },
    ...(vip ? [{ name: 'vip', type: 'boolean', nullable: true, primaryKey: false }] : []),
  ],
  indices: [],
  foreignKeys: [],
  primaryKey: { columns: ['id'] },
});
const vipView: TableSchema = {
  name: 'vip_customers',
  objectType: 'VIEW',
  columns: [],
  indices: [],
  foreignKeys: [],
  definition: 'SELECT id FROM customers WHERE vip',
};

async function changes(dialect: string) {
  const result = await new CompareModule().compare(
    [customers(true), vipView],
    [customers(false)],
    { source: dialect, target: dialect },
    { source: 'shop_new', target: 'shop_live' }
  );
  return result.tables.filter((t) => t.status !== 'UNCHANGED');
}

/** The script's lines with SQL on them. */
const code = (sql: string) => sql.split('\n').filter((line) => line.trim() && !line.trim().startsWith('--'));

describe('the migration script as a file', () => {
  it.each(['postgres', 'yugabytedb', 'mysql', 'oracle', 'db2', 'sqlserver', 'sqlite'])(
    'keeps the plan order on %s: a new view comes after the column it reads',
    async (dialect) => {
      const diffs = await changes(dialect);
      const sql = gen.generateMigrationSql(diffs, dialect, mapping);
      let from = 0;
      for (const statement of gen.generateMigrationPlan(diffs, dialect, mapping).flatMap((s) => s.statements)) {
        const at = sql.indexOf(statement, from);
        expect(at, `out of order: ${statement}`).toBeGreaterThanOrEqual(from);
        from = at + statement.length;
      }
      expect(sql.indexOf('vip_customers')).toBeGreaterThan(sql.search(/ADD (COLUMN )?.?vip/i));
    }
  );

  it.each(['postgres', 'yugabytedb'])('runs in one transaction with the schema set on %s', async (dialect) => {
    const lines = code(gen.generateMigrationSql(await changes(dialect), dialect, mapping));
    expect(lines.slice(0, 2)).toEqual(['BEGIN;', 'SET LOCAL search_path TO shop_live;']);
    expect(lines.at(-1)).toBe('COMMIT;');
  });

  it.each([
    ['cockroachdb', ['SET search_path TO shop_live;']],
    ['redshift', ['SET search_path TO shop_live;']],
    ['mysql', ['USE `shop_live`;']],
    ['mariadb', ['USE `shop_live`;']],
    ['tidb', ['USE `shop_live`;']],
    ['oracle', ['ALTER SESSION SET CURRENT_SCHEMA = "SHOP_LIVE";']],
    ['db2', ['SET CURRENT SCHEMA = SHOP_LIVE;', 'SET CURRENT PATH = SYSTEM PATH, SHOP_LIVE;']],
    ['duckdb', ["SET schema = 'shop_live';"]],
  ])('sets the schema, and opens no transaction, on %s', async (dialect, first) => {
    const lines = code(gen.generateMigrationSql(await changes(dialect), dialect, mapping));
    expect(lines.slice(0, first.length)).toEqual(first);
    expect(lines.filter((line) => /^(BEGIN|COMMIT);$/.test(line))).toEqual([]);
  });

  it.each(['sqlserver', 'azuresql', 'sqlite', 'clickhouse'])('adds nothing on %s, which has no session schema', async (dialect) => {
    const diffs = await changes(dialect);
    const first = gen.generateMigrationPlan(diffs, dialect, mapping)[0].statements[0];
    expect(code(gen.generateMigrationSql(diffs, dialect, mapping))[0]).toBe(first.split('\n')[0]);
  });

  it('names no schema when none was chosen', async () => {
    const lines = code(gen.generateMigrationSql(await changes('postgres'), 'postgres'));
    expect(lines[0]).toBe('BEGIN;');
    expect(lines.join('\n')).not.toMatch(/search_path/);
  });

  it('adds nothing to a script with nothing to run', () => {
    expect(code(gen.generateMigrationSql([], 'postgres', mapping))).toEqual([]);
  });
});
