/**
 * Migration DDL that did not converge or changed meaning — the P1 generator
 * defects from the 2026-12-07 test round. Each block names the defect it
 * pins; every one failed against the generator as it was before its fix.
 */
import { describe, it, expect } from 'vitest';
import { SqlGeneratorModule } from './sql-generator.module.js';
import type { TableDiff, TableSchema, ColumnInfo } from '../../interfaces/index.js';

const gen = new SqlGeneratorModule();

const table = (over: Partial<TableSchema> & { name: string }): TableSchema => ({
  objectType: 'TABLE',
  columns: [],
  indices: [],
  foreignKeys: [],
  ...over,
});

const plan = (diffs: TableDiff[], dialect: string, mapping?: Parameters<SqlGeneratorModule['generateMigrationPlan']>[2]) =>
  gen.generateMigrationPlan(diffs, dialect, mapping).flatMap((s) => s.statements);

describe('a sequence START difference never resets the live sequence', () => {
  const seqDiff = (source: Record<string, unknown>, target: Record<string, unknown>): TableDiff => ({
    tableName: 'ORDER_SEQ', objectType: 'SEQUENCE', status: 'MODIFIED',
    columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
    sourceTable: table({ name: 'order_seq', objectType: 'SEQUENCE', sequence: { increment: '1', ...source } }),
    targetTable: table({ name: 'order_seq', objectType: 'SEQUENCE', sequence: { increment: '1', ...target } }),
  });

  it.each(['postgres', 'yugabytedb', 'cockroachdb', 'mariadb'])('%s changes only the declared start (START WITH, no RESTART)', (dialect) => {
    const stmts = plan([seqDiff({ start: '100' }, { start: '1' })], dialect);
    const alter = stmts.find((s) => /ALTER SEQUENCE/.test(s))!;
    expect(alter).toMatch(/\bSTART WITH 100\b/);
    expect(alter).not.toMatch(/RESTART/i);
  });

  it.each(['sqlserver', 'db2', 'oracle'])('%s cannot change START in place: a review note, never RESTART', (dialect) => {
    const stmts = plan([seqDiff({ start: '100' }, { start: '1' })], dialect);
    expect(stmts.some((s) => /RESTART/i.test(s))).toBe(false);
    expect(stmts.some((s) => /^-- review: .*START WITH 100/i.test(s))).toBe(true);
  });

  it('an INCREMENT-only difference does not touch the start at all', () => {
    for (const dialect of ['postgres', 'mariadb', 'sqlserver', 'db2']) {
      const stmts = plan([seqDiff({ start: '1', increment: '5' }, { start: '1', increment: '1' })], dialect);
      expect(stmts.some((s) => /RESTART|START WITH/i.test(s)), dialect).toBe(false);
      expect(stmts.some((s) => /INCREMENT BY 5/.test(s)), dialect).toBe(true);
    }
  });
});

describe('MySQL family: the index an FK relies on is never dropped on its own (1553), and the FK is never touched', () => {
  const cols: ColumnInfo[] = [
    { name: 'id', type: 'int', nullable: false, primaryKey: true },
    { name: 'customer_id', type: 'int', nullable: false, primaryKey: false },
    { name: 'created_at', type: 'datetime', nullable: true, primaryKey: false },
  ];
  // Points at another schema and cascades: neither survives a drop/re-add,
  // because the catalog read carries no ON DELETE rule or parent schema.
  const fk = { name: 'fk_orders_customer', columns: ['customer_id'], referencedTable: 'crm.customers', referencedColumns: ['id'] };
  type Idx = { name: string; columns: string[]; unique: boolean };
  const orders = (indexDiffs: TableDiff['indexDiffs'], targetIdx: Idx[], sourceIdx: Idx[], fkDiffs: TableDiff['foreignKeyDiffs'] = [{ name: 'FK_ORDERS_CUSTOMER', status: 'UNCHANGED', source: fk, target: fk }]): TableDiff => ({
    tableName: 'ORDERS', objectType: 'TABLE', status: 'MODIFIED', columnDiffs: [], indexDiffs, foreignKeyDiffs: fkDiffs,
    sourceTable: table({ name: 'orders', columns: cols, primaryKey: { columns: ['id'] }, foreignKeys: [fk], indices: sourceIdx }),
    targetTable: table({ name: 'orders', columns: cols, primaryKey: { columns: ['id'] }, foreignKeys: [fk], indices: targetIdx }),
  });
  const oldIdx = { name: 'idx_orders_customer', columns: ['customer_id'], unique: false };
  const newIdx = { name: 'idx_orders_customer', columns: ['customer_id', 'created_at'], unique: false };
  const modified = (unique = false) => orders(
    [{ name: 'IDX_ORDERS_CUSTOMER', status: 'MODIFIED', source: { ...newIdx, unique }, target: oldIdx }], [oldIdx], [{ ...newIdx, unique }]
  );

  it('TiDB carries the FK across on a temporary copy of the old index (it checks 1553 per ALTER part)', () => {
    const stmts = plan([modified()], 'tidb');
    expect(stmts).toEqual([
      'ALTER TABLE orders ADD INDEX idx_orders_customer_fox_tmp (customer_id);',
      'ALTER TABLE orders DROP INDEX idx_orders_customer;',
      'ALTER TABLE orders ADD INDEX idx_orders_customer (customer_id, created_at);',
      'ALTER TABLE orders DROP INDEX idx_orders_customer_fox_tmp;',
    ]);
  });

  it.each(['mysql', 'mariadb'])('%s rebuilds a MODIFIED index in one ALTER and leaves the FK alone', (dialect) => {
    const stmts = plan([modified()], dialect);
    expect(stmts).toContain('ALTER TABLE orders DROP INDEX idx_orders_customer, ADD INDEX idx_orders_customer (customer_id, created_at);');
    expect(stmts.some((s) => /FOREIGN KEY|DROP INDEX idx_orders_customer ON|CREATE INDEX/.test(s))).toBe(false);
  });

  it('keeps UNIQUE in the one-statement rebuild', () => {
    expect(plan([modified(true)], 'mysql')).toContain(
      'ALTER TABLE orders DROP INDEX idx_orders_customer, ADD UNIQUE INDEX idx_orders_customer (customer_id, created_at);'
    );
  });

  it('a REMOVED index that is the only one backing an FK is kept, with a review note', () => {
    const stmts = plan([orders([{ name: 'IDX_ORDERS_CUSTOMER', status: 'REMOVED', target: oldIdx }], [oldIdx], [])], 'mysql');
    expect(stmts.some((s) => /^DROP INDEX|FOREIGN KEY/.test(s))).toBe(false);
    expect(stmts.some((s) => /^-- review: .*idx_orders_customer is kept .*fk_orders_customer/.test(s))).toBe(true);
  });

  it('a REMOVED index whose job an ADDED index takes over is dropped after the new one exists', () => {
    const renamed = { name: 'ix_cust', columns: ['customer_id'], unique: false };
    const stmts = plan([orders([
      { name: 'IDX_ORDERS_CUSTOMER', status: 'REMOVED', target: oldIdx },
      { name: 'IX_CUST', status: 'ADDED', source: renamed },
    ], [oldIdx], [renamed])], 'mysql');
    const create = stmts.indexOf('CREATE INDEX ix_cust ON orders (customer_id);');
    const drop = stmts.indexOf('DROP INDEX idx_orders_customer ON orders;');
    expect(create).toBeGreaterThanOrEqual(0);
    expect(drop).toBeGreaterThan(create);
  });

  it('parent side: an index another table\'s FK references is kept', () => {
    const uq = { name: 'uq_code', columns: ['code'], unique: true };
    const customers: TableDiff = {
      tableName: 'CUSTOMERS', objectType: 'TABLE', status: 'MODIFIED', columnDiffs: [], foreignKeyDiffs: [],
      indexDiffs: [{ name: 'UQ_CODE', status: 'REMOVED', target: uq }],
      sourceTable: table({ name: 'customers', primaryKey: { columns: ['id'] } }),
      targetTable: table({ name: 'customers', primaryKey: { columns: ['id'] }, indices: [uq] }),
    };
    const child = { name: 'fk_inv_code', columns: ['customer_code'], referencedTable: 'customers', referencedColumns: ['code'] };
    const invoices: TableDiff = {
      tableName: 'INVOICES', objectType: 'TABLE', status: 'UNCHANGED', columnDiffs: [], indexDiffs: [],
      foreignKeyDiffs: [{ name: 'FK_INV_CODE', status: 'UNCHANGED', source: child, target: child }],
      sourceTable: table({ name: 'invoices', foreignKeys: [child] }), targetTable: table({ name: 'invoices', foreignKeys: [child] }),
    };
    const stmts = gen.generateMigrationPlan([customers], 'mysql', undefined, [customers, invoices]).flatMap((s) => s.statements);
    expect(stmts.some((s) => /^DROP INDEX/.test(s))).toBe(false);
    expect(stmts.some((s) => /^-- review: .*uq_code is kept .*fk_inv_code on invoices/.test(s))).toBe(true);
  });

  it('drops a MODIFIED FK by its own name, not the uppercased compare key', () => {
    const fk2 = { ...fk, referencedColumns: ['id'] };
    const stmts = plan([orders([], [oldIdx], [oldIdx], [{ name: 'FK_ORDERS_CUSTOMER', status: 'MODIFIED', source: fk2, target: fk }])], 'mysql');
    expect(stmts).toContain('ALTER TABLE orders DROP FOREIGN KEY fk_orders_customer;');
  });

  it('PostgreSQL keeps its plain drop / create', () => {
    const stmts = plan([modified()], 'postgres');
    expect(stmts.some((s) => /ALTER TABLE orders DROP INDEX/.test(s))).toBe(false);
    expect(stmts.some((s) => /^CREATE INDEX idx_orders_customer/.test(s))).toBe(true);
  });
});

describe('a column type change keeps the column DEFAULT', () => {
  const retype = (from: string, to: string, def: string): TableDiff => ({
    tableName: 'ORDERS', objectType: 'TABLE', status: 'MODIFIED',
    columnDiffs: [{
      name: 'STATUS', status: 'MODIFIED',
      source: { name: 'status', type: to, nullable: false, defaultValue: def },
      target: { name: 'status', type: from, nullable: false, defaultValue: def },
    }],
    indexDiffs: [], foreignKeyDiffs: [],
    sourceTable: table({ name: 'orders' }),
    targetTable: table({ name: 'orders' }),
  });

  it.each(['mysql', 'mariadb', 'tidb'])('%s restates the DEFAULT in MODIFY COLUMN (MODIFY replaces the whole definition)', (dialect) => {
    const stmts = plan([retype('varchar(20)', 'varchar(40)', "'new'")], dialect);
    const modify = stmts.find((s) => /MODIFY COLUMN status/.test(s))!;
    expect(modify).toMatch(/DEFAULT 'new'/);
  });

  it('SQL Server lifts the default constraint off around ALTER COLUMN and puts the same one back (5074)', () => {
    for (const mapping of [{ targetSchema: 'dbo' }, { targetSchema: 'dbo', sourceDialect: 'postgres' }]) {
      const stmts = plan([retype('varchar(20)', 'nvarchar(40)', "('new')")], 'sqlserver', mapping);
      const modify = stmts.find((s) => s.includes('ALTER COLUMN status'))!;
      const drop = modify.search(/DROP CONSTRAINT \[' \+ @df_\w+ \+ '\]/);
      const alter = modify.search(/ALTER TABLE dbo\.orders ALTER COLUMN status \w+\(40\) NOT NULL;/);
      const restore = modify.search(/ADD CONSTRAINT \[' \+ @df_\w+ \+ '\] DEFAULT ' \+ @dd_\w+ \+ ' FOR status'/);
      expect(drop, JSON.stringify(mapping)).toBeGreaterThanOrEqual(0);
      expect(alter).toBeGreaterThan(drop);
      expect(restore).toBeGreaterThan(alter);
      expect(modify).toContain("c.name = 'status'");
    }
  });

  it('SQL Server does not put the old default back when a new one follows (varchar DEFAULT \'N/A\' → int DEFAULT 0)', () => {
    const diff = retype('varchar(20)', 'int', '((0))');
    diff.columnDiffs[0]!.target!.defaultValue = "('N/A')";
    const stmts = plan([diff], 'sqlserver', { targetSchema: 'dbo' });
    const modifyAt = stmts.findIndex((s) => s.includes('ALTER COLUMN status int'));
    expect(stmts[modifyAt]).not.toMatch(/ADD CONSTRAINT|ADD DEFAULT/);
    expect(stmts.slice(modifyAt + 1).some((s) => /ADD DEFAULT \(\(0\)\) FOR status/.test(s))).toBe(true);
  });

  it('SQL Server never declares the same variable twice in one script (no GO: Msg 134)', () => {
    const two: TableDiff = { ...retype('varchar(20)', 'varchar(40)', "('a')") };
    two.columnDiffs = [
      { name: 'A', status: 'MODIFIED', source: { name: 'a', type: 'int', nullable: false, defaultValue: '((1))' }, target: { name: 'a', type: 'smallint', nullable: false, defaultValue: '((0))' } },
      { name: 'B', status: 'MODIFIED', source: { name: 'b', type: 'int', nullable: false, defaultValue: '((2))' }, target: { name: 'b', type: 'smallint', nullable: false, defaultValue: '((2))' } },
    ];
    const script = plan([two], 'sqlserver', { targetSchema: 'dbo' }).join('\n');
    const declared = [...script.matchAll(/DECLARE (@\w+)/g), ...script.matchAll(/, (@dd_\w+) nvarchar/g)].map((m) => m[1]);
    expect(declared.length).toBeGreaterThanOrEqual(3);
    expect(new Set(declared).size).toBe(declared.length);
  });
});

describe('Oracle and Db2: quoted lowercase and mixed-case names keep their case', () => {
  const added = (name: string): TableDiff => ({
    tableName: name.toUpperCase(), objectType: 'TABLE', status: 'ADDED',
    columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
    sourceTable: table({
      name,
      columns: [
        { name: 'Id', type: 'NUMBER(10)', nullable: false, primaryKey: true },
        { name: 'NAME', type: 'VARCHAR2(50)', nullable: true, primaryKey: false },
      ],
      primaryKey: { name: 'pk_mixed', columns: ['Id'] },
      indices: [{ name: 'idx_lower', columns: ['NAME'], unique: false }],
    }),
  });

  it.each(['oracle', 'db2'])('%s quotes a name holding lowercase letters, and only those', (dialect) => {
    const stmts = plan([added('orderLines')], dialect, { sourceDialect: dialect });
    const create = stmts.find((s) => s.startsWith('CREATE TABLE'))!;
    expect(create).toContain('CREATE TABLE "orderLines"');
    expect(create).toContain('"Id"');
    expect(create).toMatch(/\bNAME VARCHAR2/);
    expect(create).toContain('CONSTRAINT "pk_mixed" PRIMARY KEY ("Id")');
    expect(stmts.some((s) => /CREATE INDEX "idx_lower" ON "orderLines" \(NAME\)/.test(s))).toBe(true);
  });

  it('an all-uppercase name stays bare', () => {
    const stmts = plan([added('ORDERS')], 'oracle');
    expect(stmts.find((s) => s.startsWith('CREATE TABLE'))).toContain('CREATE TABLE ORDERS (');
  });

  it('cross-dialect from a lowercase-folding engine still folds (orders → ORDERS)', () => {
    const stmts = plan([added('orders')], 'oracle', { sourceDialect: 'postgres' });
    expect(stmts.find((s) => s.startsWith('CREATE TABLE'))).toContain('CREATE TABLE orders (');
  });

  it('PostgreSQL output is unchanged', () => {
    const stmts = plan([added('orderLines')], 'postgres');
    expect(stmts.find((s) => s.startsWith('CREATE TABLE'))).toContain('CREATE TABLE orderLines (');
  });
});

describe('ClickHouse keeps column defaults', () => {
  const cols: ColumnInfo[] = [
    { name: 'id', type: 'UInt64', nullable: false, primaryKey: true },
    { name: 'status', type: 'String', nullable: false, primaryKey: false, defaultValue: "'new'" },
    { name: 'note', type: 'String', nullable: true, primaryKey: false, defaultValue: "'n/a'" },
  ];

  it('CREATE TABLE emits DEFAULT after the (Nullable-wrapped) type', () => {
    const stmts = plan([{
      tableName: 'EVENTS', objectType: 'TABLE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
      sourceTable: table({ name: 'events', columns: cols, primaryKey: { columns: ['id'] } }),
    }], 'clickhouse');
    const create = stmts.find((s) => s.startsWith('CREATE TABLE'))!;
    expect(create).toContain("status String DEFAULT 'new'");
    expect(create).toContain("note Nullable(String) DEFAULT 'n/a'");
  });

  it('ADD COLUMN emits the DEFAULT', () => {
    const stmts = plan([{
      tableName: 'EVENTS', objectType: 'TABLE', status: 'MODIFIED',
      columnDiffs: [{ name: 'STATUS', status: 'ADDED', source: cols[1] }],
      indexDiffs: [], foreignKeyDiffs: [],
      sourceTable: table({ name: 'events', columns: cols }), targetTable: table({ name: 'events', columns: [cols[0]!] }),
    }], 'clickhouse');
    expect(stmts).toContain("ALTER TABLE events ADD COLUMN status String DEFAULT 'new';");
  });
});

describe('SQLite UNIQUE constraints (sqlite_autoindex_*) are declared in CREATE TABLE, never CREATE INDEX', () => {
  const t = table({
    name: 'customers',
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'email', type: 'TEXT', nullable: true, primaryKey: false },
    ],
    primaryKey: { columns: ['id'] },
    indices: [{ name: 'sqlite_autoindex_customers_1', columns: ['email'], unique: true, constraint: true }],
  });

  it('a new table gets UNIQUE (email) inline and no CREATE INDEX on the reserved name', () => {
    const stmts = plan([{ tableName: 'CUSTOMERS', objectType: 'TABLE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [], sourceTable: t }], 'sqlite');
    expect(stmts.find((s) => s.startsWith('CREATE TABLE'))).toContain('UNIQUE (email)');
    expect(stmts.some((s) => /sqlite_autoindex/.test(s) && !s.startsWith('--'))).toBe(false);
  });

  it('a constraint index added to or dropped from an existing table is a review note', () => {
    const stmts = plan([{
      tableName: 'CUSTOMERS', objectType: 'TABLE', status: 'MODIFIED', columnDiffs: [], foreignKeyDiffs: [],
      indexDiffs: [
        { name: 'SQLITE_AUTOINDEX_CUSTOMERS_1', status: 'ADDED', source: { name: 'sqlite_autoindex_customers_1', columns: ['email'], unique: true, constraint: true } },
        { name: 'SQLITE_AUTOINDEX_CUSTOMERS_2', status: 'REMOVED', target: { name: 'sqlite_autoindex_customers_2', columns: ['id', 'email'], unique: true, constraint: true } },
      ],
      sourceTable: t, targetTable: t,
    }], 'sqlite');
    expect(stmts.filter((s) => /sqlite_autoindex/.test(s)).every((s) => s.startsWith('-- review:'))).toBe(true);
    expect(stmts.filter((s) => /sqlite_autoindex/.test(s))).toHaveLength(2);
  });
});

describe('Oracle column types survive as declared', () => {
  const t = table({
    name: 'ORDERS',
    columns: [
      { name: 'ID', type: 'NUMBER', nullable: false, primaryKey: true, identity: true, identityGeneration: 'BY DEFAULT' },
      { name: 'NAME', type: 'VARCHAR2(50 CHAR)', nullable: true, primaryKey: false },
    ],
  });
  const create = (dialect: string, sourceDialect?: string) =>
    plan([{ tableName: 'ORDERS', objectType: 'TABLE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [], sourceTable: t }],
      dialect, sourceDialect ? { sourceDialect } : undefined).find((s) => s.startsWith('CREATE TABLE'))!;

  it('same dialect: identity BY DEFAULT and CHAR length semantics are emitted as read', () => {
    const ddl = create('oracle');
    expect(ddl).toContain('ID NUMBER GENERATED BY DEFAULT AS IDENTITY NOT NULL');
    expect(ddl).toContain('NAME VARCHAR2(50 CHAR)');
  });

  it('cross-dialect: the CHAR-qualified length is still a length', () => {
    expect(create('postgres', 'oracle')).toMatch(/NAME varchar\(50\)/i);
  });
});

describe('SQLite: a named UNIQUE constraint from another engine stays a unique index', () => {
  const uq = { name: 'UQ_customers_email', columns: ['email'], unique: true, constraint: true };
  const t = table({ name: 'customers', columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }, { name: 'email', type: 'TEXT', nullable: true, primaryKey: false }], indices: [uq] });

  it('CREATE TABLE is followed by CREATE UNIQUE INDEX under its own name', () => {
    const stmts = plan([{ tableName: 'CUSTOMERS', objectType: 'TABLE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [], sourceTable: t }], 'sqlite');
    expect(stmts.find((s) => s.startsWith('CREATE TABLE'))).not.toContain('UNIQUE (');
    expect(stmts).toContain('CREATE UNIQUE INDEX IF NOT EXISTS UQ_customers_email ON customers (email);');
  });

  it('added and removed ones are real statements, not notes', () => {
    const stmts = plan([{
      tableName: 'CUSTOMERS', objectType: 'TABLE', status: 'MODIFIED', columnDiffs: [], foreignKeyDiffs: [],
      indexDiffs: [
        { name: 'UQ_CUSTOMERS_EMAIL', status: 'ADDED', source: uq },
        { name: 'UQ_OLD', status: 'REMOVED', target: { name: 'UQ_old', columns: ['id', 'email'], unique: true, constraint: true } },
      ],
      sourceTable: t, targetTable: t,
    }], 'sqlite');
    expect(stmts).toContain('CREATE UNIQUE INDEX IF NOT EXISTS UQ_customers_email ON customers (email);');
    expect(stmts).toContain('DROP INDEX IF EXISTS UQ_old;');
  });
});

describe('cross-dialect CREATE / ADD COLUMN: only literal defaults travel', () => {
  const cols: ColumnInfo[] = [
    { name: 'id', type: 'integer', nullable: false, primaryKey: true, defaultValue: "nextval('orders_id_seq'::regclass)" },
    { name: 'status', type: 'character varying(20)', nullable: true, primaryKey: false, defaultValue: "'new'::character varying" },
    { name: 'qty', type: 'integer', nullable: true, primaryKey: false, defaultValue: '0' },
  ];
  const created = (dialect: string) => plan([{ tableName: 'ORDERS', objectType: 'TABLE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
    sourceTable: table({ name: 'orders', columns: cols, primaryKey: { columns: ['id'] } }) }], dialect, { sourceDialect: 'postgres' });

  it.each(['clickhouse', 'mysql'])('PostgreSQL → %s: nextval() becomes a review note; literals stay, casts come off', (dialect) => {
    const stmts = created(dialect);
    const create = stmts.find((s) => s.startsWith('CREATE TABLE'))!;
    expect(create).not.toContain('nextval');
    expect(create).toMatch(/status .*DEFAULT 'new'/);
    expect(create).not.toContain('::');
    expect(create).toMatch(/qty .*DEFAULT 0/);
    expect(stmts.some((s) => /^-- review: id: default 'nextval/.test(s))).toBe(true);
  });

  it('ADD COLUMN cross-dialect gets the same treatment', () => {
    const stmts = plan([{ tableName: 'ORDERS', objectType: 'TABLE', status: 'MODIFIED', columnDiffs: [{ name: 'ID2', status: 'ADDED', source: { ...cols[0]!, name: 'id2' } }],
      indexDiffs: [], foreignKeyDiffs: [], sourceTable: table({ name: 'orders' }), targetTable: table({ name: 'orders' }) }], 'clickhouse', { sourceDialect: 'postgres' });
    expect(stmts.some((s) => s.startsWith('ALTER TABLE orders ADD COLUMN id2') && !s.includes('nextval'))).toBe(true);
    expect(stmts.some((s) => /^-- review: id2: default/.test(s))).toBe(true);
  });

  it('same dialect keeps the default as read', () => {
    expect(plan([{ tableName: 'ORDERS', objectType: 'TABLE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
      sourceTable: table({ name: 'orders', columns: cols }) }], 'postgres', { sourceDialect: 'postgres' }).find((s) => s.startsWith('CREATE TABLE'))).toContain("nextval('orders_id_seq'::regclass)");
  });
});

describe('identifier case when the source engine is not named', () => {
  const added = (name: string): TableDiff => ({ tableName: name.toUpperCase(), objectType: 'TABLE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
    sourceTable: table({ name, columns: [{ name: 'id', type: 'NUMBER(10)', nullable: false, primaryKey: true }] }) });

  it('a migration plan with no sourceDialect folds, as before (the workflow bridge case)', () => {
    expect(plan([added('orders')], 'oracle', { targetSchema: 'APP' }).find((s) => s.startsWith('CREATE TABLE'))).toContain('CREATE TABLE APP.orders (');
  });

  it('generateObjectDdl renders in the dialect it is given: a MySQL table is never quoted Db2-style', () => {
    const t = table({ name: 'orders', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }] });
    expect(gen.generateObjectDdl(t, 'mysql')).toContain('CREATE TABLE orders (');
    expect(gen.generateObjectDdl(t, 'oracle')).toContain('CREATE TABLE "orders" (');
  });
});
