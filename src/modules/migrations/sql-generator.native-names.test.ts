import { describe, it, expect } from 'vitest';
import { SqlGeneratorModule } from './sql-generator.module.js';
import type { TableDiff, TableSchema } from '../../interfaces/index.js';

/**
 * Compare keys are uppercased match names; DDL must use the catalog's own
 * spelling. A foreign key added to an existing table was emitted under its
 * key — `fk_ol_orders` landed as FK_OL_ORDERS on SQL Server and Db2.
 */
const table = (over: Partial<TableSchema> & { name: string }): TableSchema => ({
  objectType: 'TABLE', columns: [], indices: [], foreignKeys: [], ...over,
});

const fk = { name: 'fk_ol_orders', columns: ['orderId'], referencedTable: 'orders', referencedColumns: ['orderId'] };

const modifiedWithNewFk = (): TableDiff => ({
  tableName: 'ORDERLINES',
  objectType: 'TABLE',
  status: 'MODIFIED',
  sourceTable: table({ name: 'orderLines', columns: [{ name: 'orderId', type: 'int', nullable: true, primaryKey: false }], foreignKeys: [fk] }),
  targetTable: table({ name: 'orderLines', columns: [{ name: 'orderId', type: 'int', nullable: true, primaryKey: false }] }),
  columnDiffs: [],
  indexDiffs: [],
  // compare.module keys the diff by the uppercased name and passes the whole ForeignKeyInfo as `source`
  foreignKeyDiffs: [{ name: 'FK_OL_ORDERS', status: 'ADDED', source: fk }],
});

describe('SqlGeneratorModule — native identifier casing', () => {
  it('adds a new foreign key under its catalog name on SQL Server', () => {
    const sql = new SqlGeneratorModule()
      .generateMigrationPlan([modifiedWithNewFk()], 'sqlserver', { sourceDialect: 'sqlserver', targetDialect: 'sqlserver' })
      .flatMap((s) => s.statements).join('\n');
    expect(sql).toContain('ADD CONSTRAINT fk_ol_orders FOREIGN KEY');
    expect(sql).not.toContain('FK_OL_ORDERS');
  });

  it('adds a new foreign key under its quoted catalog name on Db2', () => {
    const sql = new SqlGeneratorModule()
      .generateMigrationPlan([modifiedWithNewFk()], 'db2', { sourceDialect: 'db2', targetDialect: 'db2' })
      .flatMap((s) => s.statements).join('\n');
    expect(sql).toContain('ADD CONSTRAINT "fk_ol_orders" FOREIGN KEY');
    expect(sql).not.toContain('FK_OL_ORDERS');
  });
});
