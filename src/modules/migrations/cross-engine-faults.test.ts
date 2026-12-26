import { describe, expect, it } from 'vitest';
import type { TableSchema } from '../../interfaces/index.js';
import { resolveDialect } from '../dialect/registry.js';
import { CompareModule } from '../schema-diff/compare.module.js';
import { SqlGeneratorModule } from './sql-generator.module.js';

/** Faults found by migrating between live engines (foxschema: cross-dialect-live.test.ts). */

const table = (columns: Array<Partial<TableSchema['columns'][number]> & { name: string; type: string }>): TableSchema => ({
  name: 'people',
  objectType: 'TABLE',
  columns: columns.map((c) => ({ nullable: true, primaryKey: false, ...c })),
  indices: [],
  foreignKeys: [],
});
const role: TableSchema = { name: 'READER', objectType: 'ROLE', columns: [], indices: [], foreignKeys: [] };

async function script(source: TableSchema[], target: TableSchema[], from: string, to: string): Promise<string> {
  const { tables } = await new CompareModule().compare(source, target, { source: from, target: to });
  const changed = tables.filter((t) => t.status !== 'UNCHANGED');
  return new SqlGeneratorModule()
    .generateMigrationPlan(changed, to, { sourceDialect: from, targetDialect: to, sourceSchema: 'a', targetSchema: 'b' }, tables)
    .flatMap((s) => s.statements)
    .join('\n');
}

describe('SQL Server text', () => {
  const render = (type: string) => resolveDialect('sqlserver').renderType(resolveDialect('postgres').parseType(type)).sql;

  it('is Unicode when it comes from another engine', () => {
    expect(render('character varying(80)')).toBe('nvarchar(80)');
    expect(render('character(4)')).toBe('nchar(4)');
    expect(render('character varying(4000)')).toBe('nvarchar(4000)');
    expect(render('character varying(4001)')).toBe('nvarchar(max)');
  });

  it('is left as written between two SQL Servers', async () => {
    expect(await script([table([{ name: 'a', type: 'varchar(80)' }])], [], 'sqlserver', 'sqlserver')).toContain('varchar(80)');
    expect(await script([table([{ name: 'a', type: 'varchar(80)' }])], [], 'sqlserver', 'sqlserver')).not.toContain('nvarchar');
  });

  it('compares equal to the varchar it came from', async () => {
    expect(await script([table([{ name: 'a', type: 'character varying(80)' }])], [table([{ name: 'a', type: 'nvarchar(80)' }])], 'postgres', 'sqlserver')).toBe('');
  });
});

describe('collations', () => {
  const text = (collation: string, type = 'varchar(80)') => ({ name: 'a', type, collation });

  it.each([['mysql', 'postgres', 'utf8mb4_0900_ai_ci'], ['sqlserver', 'mysql', 'SQL_Latin1_General_CP1_CI_AS'], ['mysql', 'mariadb', 'utf8mb4_0900_ai_ci']])(
    'of %s are not written on %s', async (from, to, name) => {
      expect(await script([table([text(name)])], [], from, to)).not.toContain('COLLATE');
      const wider = await script([table([text(name, 'varchar(90)'), { name: 'b', type: 'varchar(5)', collation: name }])], [table([{ name: 'a', type: 'varchar(80)' }])], from, to);
      expect(wider).toContain('90');
      expect(wider).not.toContain('COLLATE');
    });

  it('stay within one engine, and between MySQL and MariaDB when both have them', async () => {
    expect(await script([table([text('utf8mb4_0900_ai_ci')])], [], 'mysql', 'mysql')).toContain('COLLATE utf8mb4_0900_ai_ci');
    expect(await script([table([text('utf8mb4_bin')])], [], 'mysql', 'mariadb')).toContain('COLLATE utf8mb4_bin');
  });

  it('that only one of MySQL and MariaDB has are no difference', async () => {
    expect(await script([table([text('utf8mb4_0900_ai_ci')])], [table([text('utf8mb4_uca1400_ai_ci')])], 'mysql', 'mariadb')).toBe('');
    expect(await script([table([text('utf8mb4_bin')])], [table([text('utf8mb4_general_ci')])], 'mysql', 'mariadb')).toContain('utf8mb4_bin');
  });
});

describe('roles', () => {
  it('are not migrated between different engines, either way', async () => {
    expect(await script([role], [], 'db2', 'mysql')).toBe('');
    expect(await script([], [role], 'mysql', 'db2')).toBe('');
  });

  it('are compared between two Db2 databases, with a drop Db2 accepts', async () => {
    expect(await script([role], [], 'db2', 'db2')).toContain('CREATE ROLE READER;');
    expect(await script([], [role], 'db2', 'db2')).toContain('DROP ROLE READER;');
  });
});

describe('CockroachDB types', () => {
  const render = (from: string, type: string) => resolveDialect('cockroachdb').renderType(resolveDialect(from).parseType(type));

  it('names a 32-bit integer int4, since integer is 64-bit there', () => {
    expect(render('postgres', 'integer').sql).toBe('int4');
    expect(render('postgres', 'bigint').sql).toBe('bigint');
  });

  it('caps fractional seconds at 6, with a warning', () => {
    expect(render('sqlserver', 'datetime2(7)')).toMatchObject({ sql: 'timestamp(6)', warning: expect.stringContaining('6') });
    expect(render('postgres', 'timestamp(3) without time zone').sql).toBe('timestamp(3)');
  });
});
