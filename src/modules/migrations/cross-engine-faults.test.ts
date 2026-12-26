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

describe('boolean defaults', () => {
  const flag = (type: string, defaultValue: string) => table([{ name: 'active', type, defaultValue }]);

  it.each([
    ['mysql', 'tinyint(1)', '1', 'postgres', 'DEFAULT true'],
    ['mysql', 'tinyint(1)', '0', 'cockroachdb', 'DEFAULT false'],
    ['sqlserver', 'bit', '((1))', 'postgres', 'DEFAULT true'],
    ['sqlite', 'BOOLEAN', '1', 'db2', 'DEFAULT true'],
    ['postgres', 'boolean', 'true', 'mysql', 'DEFAULT 1'],
    ['postgres', 'boolean', 'false', 'sqlserver', 'DEFAULT 0'],
    ['postgres', 'boolean', 'true', 'oracle', 'DEFAULT 1'],
    ['postgres', 'boolean', 'true', 'sqlite', 'DEFAULT 1'],
  ])('%s %s DEFAULT %s goes to %s as %s', async (from, type, value, to, expected) => {
    expect(await script([flag(type, value)], [], from, to)).toContain(expected);
    // ADD COLUMN takes another path than CREATE TABLE.
    const before = table([{ name: 'id', type: 'integer' }]);
    const after = { ...before, columns: [...before.columns, ...flag(type, value).columns] };
    expect(await script([after], [before], from, to)).toContain(expected);
  });

  it('are compared as values, and a real change still shows', async () => {
    expect(await script([flag('boolean', 'true')], [flag('tinyint(1)', '1')], 'postgres', 'mysql')).toBe('');
    expect(await script([flag('boolean', 'true')], [flag('tinyint(1)', '0')], 'postgres', 'mysql')).not.toBe('');
  });

  it('leave a number that is not a boolean alone', async () => {
    expect(await script([flag('int', '1')], [], 'mysql', 'postgres')).toContain('integer DEFAULT 1');
  });
});

it("a SQLite foreign key names its parent without the schema", async () => {
  const child: TableSchema = {
    ...table([{ name: 'parent_id', type: 'INTEGER' }]),
    foreignKeys: [{ name: 'fk_parent', columns: ['parent_id'], referencedTable: 'main.parent', referencedColumns: ['id'] }],
  };
  const { tables } = await new CompareModule().compare([child], [], { source: 'sqlite', target: 'sqlite' });
  const sql = new SqlGeneratorModule()
    .generateMigrationPlan(tables, 'sqlite', { sourceDialect: 'sqlite', targetDialect: 'sqlite', targetSchema: 'main' }, tables)
    .flatMap((x) => x.statements).join('\n');
  expect(sql).toContain('CREATE TABLE main.people');
  expect(sql).toContain('REFERENCES parent (');
});

describe('after a migration nothing is left to change', () => {
  const column = (type: string, defaultValue?: string) => [table([{ name: 'c', type, defaultValue }])];

  it.each([
    ['postgres', 'boolean', 'sqlite', 'INTEGER'],
    ['mysql', 'tinyint(1)', 'oracle', 'NUMBER(1,0)'],
    ['postgres', 'bigint', 'sqlite', 'INTEGER'],
    ['postgres', 'integer', 'oracle', 'NUMBER(10,0)'],
    ['postgres', 'date', 'sqlite', 'TEXT'],
    ['sqlite', 'DATETIME', 'sqlserver', 'datetime2'],
    ['sqlserver', 'datetime2(7)', 'postgres', 'timestamp(6) without time zone'],
    ['mysql', 'varchar(120)', 'sqlite', 'VARCHAR(80)'],
  ])('%s %s and %s %s, in both directions', async (from, type, to, became) => {
    expect(await script(column(type), column(became), from, to)).toBe('');
    if (type !== 'varchar(120)') expect(await script(column(became), column(type), to, from)).toBe('');
  });

  it.each([
    ['postgres', 'integer', 'oracle', 'NUMBER(20,0)'],
    ['postgres', 'text', 'sqlite', 'INTEGER'],
    ['postgres', 'character varying(120)', 'mysql', 'varchar(80)'],
    ['sqlite', 'VARCHAR(120)', 'postgres', 'character varying(80)'],
    ['postgres', 'numeric(10,2)', 'oracle', 'NUMBER(10,0)'],
  ])('%s %s and %s %s are still a change', async (from, type, to, other) => {
    expect(await script(column(type), column(other), from, to)).not.toBe('');
  });

  it('leaves a matching type alone when only the nullability changes', async () => {
    const sql = await script(
      [table([{ name: 'c', type: 'INTEGER', nullable: false }])], column('bigint'), 'sqlite', 'postgres'
    );
    expect(sql).toContain('SET NOT NULL');
    expect(sql).not.toMatch(/TYPE integer/i);
  });

  it('reads int(11) and int as one type in the MySQL family, but not tinyint(1) and tinyint', async () => {
    expect(await script(column('int'), column('int(11)'), 'mysql', 'mariadb')).toBe('');
    expect(await script(column('bigint(20) unsigned'), column('bigint unsigned'), 'mariadb', 'mysql')).toBe('');
    expect(await script(column('bigint(20) unsigned'), column('bigint'), 'mariadb', 'mysql')).not.toBe('');
    expect(await script(column('tinyint(1)'), column('tinyint'), 'mysql', 'mariadb')).not.toBe('');
  });

  it('reads a cast NULL default as no default', async () => {
    expect(await script(column('varchar(9)', 'NULL'), column('character varying(9)', 'NULL::character varying'), 'mariadb', 'postgres')).toBe('');
    expect(await script(column('varchar(9)'), column('character varying(9)', "'NULL::x'"), 'mariadb', 'postgres')).not.toBe('');
  });
});

describe('foreign keys between engines', () => {
  const child = (names: string[], indexed = false): TableSchema => ({
    ...table([{ name: 'made_by', type: 'int' }, { name: 'seen_by', type: 'int' }]),
    indices: indexed ? names.map((name, i) => ({ name, columns: [['made_by', 'seen_by'][i]!], unique: false })) : [],
    foreignKeys: names.map((name, i) => ({
      name, columns: [['made_by', 'seen_by'][i]!], referencedTable: 'users', referencedColumns: ['id'],
    })),
  });

  it('match by what they say when SQLite gives them one made-up name', async () => {
    expect(await script([child(['fk_made', 'fk_seen'])], [child(['fk_people_users', 'fk_people_users'])], 'postgres', 'sqlite')).toBe('');
  });

  it('still show one that is missing', async () => {
    expect(await script([child(['fk_made', 'fk_seen'])], [child(['other'])], 'postgres', 'mysql')).toContain('fk_seen');
  });

  it("do not report the index MySQL makes for them, but do report another", async () => {
    expect(await script([child(['fk_made'])], [child(['fk_made'], true)], 'sqlite', 'mysql')).toBe('');
    expect(await script([child(['fk_made'], true)], [child(['fk_made'])], 'mysql', 'sqlite')).toBe('');
    expect(await script([child(['fk_made'], true)], [child([])], 'mysql', 'postgres')).toContain('CREATE INDEX');
    const extra = child(['fk_made'], true);
    extra.indices.push({ name: 'ix_seen', columns: ['seen_by'], unique: false });
    expect(await script([child(['fk_made'])], [extra], 'sqlite', 'mysql')).toContain('ix_seen');
  });
});

it('PostgreSQL is asked for the six digits of a second it keeps, with a note', async () => {
  const sql = await script([table([{ name: 'c', type: 'datetime2(7)' }])], [], 'sqlserver', 'postgres');
  expect(sql).toContain('timestamp(6)');
  expect(sql).toContain('capped at 6');
});
