/**
 * Writes that hid behind a read-looking first verb (P0-16, P0-17).
 *
 * P0-16: T-SQL needs no `;` between statements, so `SELECT 1 DELETE FROM t`
 * is two statements that the mssql driver runs as one batch.
 * P0-17: `EXPLAIN ANALYSE`, option lists, quoted option names and MySQL's
 * `DESC ANALYZE` execute the statement they explain.
 */
import { describe, expect, it } from 'vitest';
import {
  isInsertWriteStatement,
  isMutatingDmlStatement,
  isPageableStatement,
  isWriteStatement,
  requiresWritePermission,
  sqlStatementCategories,
  sqlStatementCount,
  statementVerb,
} from './sql-splitter.js';

const TSQL = ['sqlserver', 'azuresql'] as const;

describe('P0-16: T-SQL statements without a `;` are statements', () => {
  const hidden: Array<[string, string]> = [
    ['SELECT 1 AS a DELETE FROM dbo.t SELECT 2 AS b ORDER BY 1', 'dml'],
    ['SELECT 1 DROP TABLE dbo.t', 'ddl'],
    ['SELECT name FROM sys.tables GRANT CONTROL ON SCHEMA::dbo TO public', 'grant'],
    ['SELECT 1 UPDATE dbo.t SET a = 1', 'dml'],
    ['SELECT 1 INSERT INTO dbo.t VALUES (1)', 'dml'],
    ['SELECT 1 MERGE dbo.t USING s ON 1 = 1 WHEN MATCHED THEN DELETE;', 'dml'],
    ['SELECT 1 TRUNCATE TABLE dbo.t', 'ddl'],
    ['SELECT 1 EXEC sp_configure', 'ddl'],
    ["SELECT 1 EXECUTE ('DROP TABLE t')", 'ddl'],
    ['SELECT 1 ALTER LOGIN sa ENABLE', 'ddl'],
    ['SELECT 1 CREATE LOGIN x WITH PASSWORD = 1', 'ddl'],
    ['SELECT 1 DENY SELECT ON t TO u', 'grant'],
    ['SELECT 1 REVOKE SELECT ON t FROM u', 'grant'],
    ['SELECT 1 SHUTDOWN', 'ddl'],
    ['SELECT 1 KILL 52', 'ddl'],
    ["SELECT 1 BACKUP DATABASE d TO DISK = 'x'", 'ddl'],
    ['SELECT 1 DBCC FREEPROCCACHE', 'ddl'],
    ['SELECT 1 DECLARE @x int', 'ddl'],
    ['SELECT 1 SET ROWCOUNT 0', 'ddl'],
    ['SELECT 1 BEGIN TRAN', 'ddl'],
    ['SELECT 1 IF 1 = 1 DELETE FROM t', 'dml'],
    ['SELECT 1 WAITFOR DELAY 1', 'ddl'],
    ['SELECT 1 USE master', 'ddl'],
    ["SELECT 1 BULK INSERT t FROM 'f'", 'ddl'],
    ['SELECT 1 lbl: DELETE FROM t', 'dml'],
    ['SELECT 1 FOR DELETE FROM t', 'dml'],
    ['SELECT 1 THEN DELETE FROM t', 'dml'],
    ['CLOSE MASTER KEY UPDATE t SET a = 1', 'dml'],
    ['UPDATE STATISTICS t SET NOCOUNT ON', 'ddl'],
    // A leading paren, a CTE, a subquery: the hidden statement still counts.
    ['(SELECT 1) DELETE FROM t', 'dml'],
    ['WITH c AS (SELECT 1 AS a) SELECT a FROM c DELETE FROM t', 'dml'],
    ['SELECT * FROM (SELECT 1 AS a) x WHERE a IN (SELECT 1) DELETE FROM t', 'dml'],
    // Comments, strings and brackets between the two do not hide it.
    ["SELECT 'x' /* c */ DELETE FROM t", 'dml'],
    ['SELECT [delete] -- c\nDELETE FROM t', 'dml'],
    // One write cannot vouch for a second one of another kind.
    ['UPDATE t SET a = 1 WHERE id = 1 GRANT SELECT ON t TO u', 'grant'],
    ['DELETE FROM t WHERE id = 1 DROP TABLE t', 'ddl'],
    ['UPDATE t SET a = 1 SET IDENTITY_INSERT t ON', 'ddl'],
    // INSERT … EXEC runs a procedure.
    ['INSERT INTO t EXEC dbo.p', 'ddl'],
    // ON of a SET option is not ON DELETE of a foreign key.
    ['SET NOCOUNT ON DELETE FROM t', 'dml'],
    ['ALTER DATABASE d SET ANSI_NULLS ON DELETE FROM t', 'dml'],
    // A routine-less CREATE does not own what follows it.
    ['CREATE TABLE t (a int) GRANT SELECT ON t TO u', 'grant'],
    ['CREATE SCHEMA s AUTHORIZATION dbo GRANT SELECT ON SCHEMA::s TO public', 'grant'],
    // Not a T-SQL statement, so not a plan: SQL Server runs the DELETE.
    ['EXPLAIN DELETE FROM t', 'dml'],
  ];

  for (const dialect of TSQL) {
    for (const [sql, category] of hidden) {
      it(`${dialect}: ${JSON.stringify(sql)} needs ${category}`, () => {
        expect(sqlStatementCategories(sql, dialect)).toContain(category);
        expect(requiresWritePermission(sql, dialect)).toBe(true);
        expect(sqlStatementCount(sql, dialect)).toBeGreaterThan(1);
        expect(isPageableStatement(sql, dialect)).toBe(false);
      });
    }
  }

  it('the audit repro is three statements: read, dml, read', () => {
    expect(sqlStatementCategories('SELECT 1 AS a DELETE FROM dbo.t SELECT 2 AS b ORDER BY 1', 'sqlserver')).toEqual([
      'read',
      'dml',
      'read',
    ]);
    expect(sqlStatementCount('SELECT 1 AS a DELETE FROM dbo.t SELECT 2 AS b ORDER BY 1', 'sqlserver')).toBe(3);
  });

  it('Safe Mode sees the hidden write too', () => {
    expect(isWriteStatement('SELECT 1 DELETE FROM t', 'sqlserver')).toBe(true);
    expect(isMutatingDmlStatement('SELECT 1 DELETE FROM t', 'sqlserver')).toBe(true);
    expect(isInsertWriteStatement('INSERT INTO t VALUES (1) DELETE FROM t', 'sqlserver')).toBe(false);
  });

  it('two SELECTs are two statements, so neither is paged', () => {
    expect(sqlStatementCount('SELECT 1 SELECT 2', 'sqlserver')).toBe(2);
    expect(sqlStatementCategories('SELECT 1 SELECT 2', 'sqlserver')).toEqual(['read', 'read']);
    expect(isPageableStatement('SELECT 1 SELECT 2 ORDER BY 1', 'sqlserver')).toBe(false);
  });

  it('a dialect we cannot name might be SQL Server', () => {
    expect(requiresWritePermission('SELECT 1 DELETE FROM t')).toBe(true);
    expect(requiresWritePermission('SELECT 1 DELETE FROM t', 'sybase')).toBe(true);
  });

  // Words a statement owns: still one statement, still its own category.
  const single: Array<[string, string]> = [
    ['SELECT a FROM t', 'read'],
    ['SELECT a, b FROM t WHERE a = 1 ORDER BY b OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY', 'read'],
    ['SELECT a FROM t UNION ALL SELECT b FROM u EXCEPT SELECT c FROM v INTERSECT SELECT d FROM w', 'read'],
    ['SELECT a FROM t1 INNER MERGE JOIN t2 ON t1.id = t2.id', 'read'],
    ['SELECT CASE WHEN a = 1 THEN 2 ELSE 3 END AS x FROM t OPTION (RECOMPILE)', 'read'],
    ['SELECT ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) FROM t FOR XML PATH', 'read'],
    ['SELECT a FROM t WITH (NOLOCK) WHERE EXISTS (SELECT 1 FROM u)', 'read'],
    ['SELECT @update = 1, #delete.a, x.[drop] FROM #delete', 'read'],
    ['WITH c AS (SELECT 1 AS a), d AS (SELECT 2 AS b) SELECT * FROM c, d', 'read'],
    ['UPDATE dbo.t SET a = 1, b = 2 WHERE id = 3', 'dml'],
    ['UPDATE TOP (10) t SET a = 1 OUTPUT inserted.a FROM t INNER JOIN u ON t.id = u.id WHERE u.x = 1', 'dml'],
    ['WITH c AS (SELECT id FROM t) UPDATE c SET a = 1', 'dml'],
    ['WITH c AS (SELECT id FROM t) DELETE FROM c', 'dml'],
    ['INSERT INTO t (a) SELECT a FROM u', 'dml'],
    ['INSERT INTO t WITH (TABLOCK) (a) VALUES (1), (2)', 'dml'],
    ['INSERT INTO t DEFAULT VALUES', 'dml'],
    ['DELETE TOP (5) FROM t OUTPUT deleted.* WHERE a = 1', 'dml'],
    [
      'MERGE dbo.t AS tgt USING s ON tgt.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a ' +
        'WHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a) WHEN NOT MATCHED BY SOURCE THEN DELETE;',
      'dml',
    ],
    ['ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES u (id) ON DELETE CASCADE ON UPDATE SET NULL', 'ddl'],
    ['ALTER TABLE t ALTER COLUMN a int NOT NULL', 'ddl'],
    ['ALTER TABLE t DROP COLUMN IF EXISTS a', 'ddl'],
    ['ALTER TABLE t ENABLE TRIGGER ALL', 'ddl'],
    ['ALTER DATABASE d SET SINGLE_USER WITH ROLLBACK IMMEDIATE', 'ddl'],
    ['ALTER PARTITION FUNCTION pf () MERGE RANGE (1)', 'ddl'],
    ['DROP TABLE IF EXISTS dbo.t', 'ddl'],
    ['CREATE OR ALTER VIEW v AS SELECT a FROM t', 'ddl'],
    ['CREATE PROCEDURE p AS SELECT 1 DELETE FROM t UPDATE t SET a = 1', 'ddl'],
    ['CREATE OR ALTER PROCEDURE p AS BEGIN SET NOCOUNT ON; DELETE FROM t; END', 'ddl'],
    ['ALTER FUNCTION f () RETURNS int AS BEGIN RETURN 1 END', 'ddl'],
    ['DECLARE c CURSOR FOR SELECT a FROM t FOR UPDATE OF a', 'ddl'],
    ['GRANT SELECT, INSERT, UPDATE, DELETE, EXECUTE ON SCHEMA::dbo TO u WITH GRANT OPTION', 'grant'],
    ['GRANT CREATE TABLE, ALTER ANY SCHEMA, BACKUP DATABASE TO u', 'grant'],
    ["EXECUTE AS USER = 'u' WITH NO REVERT", 'ddl'],
    ["BULK INSERT t FROM 'f' WITH (FIRSTROW = 2)", 'ddl'],
  ];

  for (const [sql, category] of single) {
    it(`sqlserver: ${JSON.stringify(sql)} is one ${category} statement`, () => {
      expect(sqlStatementCount(sql, 'sqlserver')).toBe(1);
      expect(sqlStatementCategories(sql, 'sqlserver')).toEqual([category]);
    });
  }

  it('a plain T-SQL read still pages', () => {
    expect(isPageableStatement('SELECT a FROM t ORDER BY a', 'sqlserver')).toBe(true);
    expect(isPageableStatement('WITH c AS (SELECT 1 AS a) SELECT a FROM c', 'azuresql')).toBe(true);
  });

  it('the datagrid verb gate still sees the first verb of a single statement', () => {
    expect(statementVerb('UPDATE [dbo].[t] SET [a] = @p0 WHERE [id] = @p1', 'sqlserver')).toBe('update');
    expect(sqlStatementCount('UPDATE [dbo].[t] SET [a] = @p0 WHERE [id] = @p1', 'sqlserver')).toBe(1);
  });

  it('other dialects need a `;`, so the same text is one statement there', () => {
    for (const dialect of ['postgres', 'mysql', 'oracle', 'db2', 'sqlite']) {
      expect(sqlStatementCount('SELECT 1 AS a DELETE FROM t', dialect)).toBe(1);
    }
    // ClickHouse mutations stay one ALTER, with or without a dialect.
    for (const dialect of ['clickhouse', undefined]) {
      expect(sqlStatementCount('ALTER TABLE events DELETE WHERE id = 1', dialect)).toBe(1);
      expect(sqlStatementCount('ALTER TABLE events UPDATE note = 1 WHERE id = 1', dialect)).toBe(1);
    }
    // Postgres upserts and row locks stay one statement on Postgres.
    expect(sqlStatementCount('INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 1', 'postgres')).toBe(1);
  });
});

describe('P0-17: EXPLAIN that executes inherits the statement it runs', () => {
  const executes: Array<[string, string, string]> = [
    ['EXPLAIN ANALYSE DELETE FROM t', 'postgres', 'dml'],
    ['explain analyse update t set a = 1', 'postgres', 'dml'],
    ['EXPLAIN (FORMAT JSON, ANALYSE) INSERT INTO t VALUES (1)', 'postgres', 'dml'],
    ['EXPLAIN (ANALYSE) DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN (Analyse true) DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN (ANALYZE on) DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN (ANALYZE 1) DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN (VERBOSE, BUFFERS, ANALYZE) DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN ( verbose ,analyze ) DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN ANALYSE VERBOSE DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN ANALYSE CREATE TABLE t2 AS SELECT 1', 'postgres', 'ddl'],
    // Postgres reads a quoted option name as that name: "analyze" runs the statement.
    ['EXPLAIN ("analyze") DELETE FROM t', 'postgres', 'dml'],
    ['EXPLAIN ("analyze", "format" json) DELETE FROM t', 'cockroachdb', 'dml'],
    // An option this file does not know fails closed.
    ['EXPLAIN (SOMETHING_NEW) DELETE FROM t', 'postgres', 'dml'],
    ["EXPLAIN (FORMAT 'json', ANALYSE) DELETE FROM t", 'redshift', 'dml'],
    // MySQL 8.0.18+ runs the statement for EXPLAIN ANALYZE and its synonyms.
    ['EXPLAIN ANALYZE DELETE FROM t', 'mysql', 'dml'],
    ['DESC ANALYZE DELETE FROM t', 'mysql', 'dml'],
    ['DESCRIBE ANALYZE UPDATE t SET a = 1', 'mysql', 'dml'],
    ['describe analyze format=tree delete from t', 'mariadb', 'dml'],
    ['EXPLAIN FORMAT=TREE ANALYZE DELETE FROM t', 'mysql', 'dml'],
  ];
  for (const [sql, dialect, category] of executes) {
    it(`${dialect}: ${JSON.stringify(sql)} needs ${category}`, () => {
      expect(sqlStatementCategories(sql, dialect)).toContain(category);
      expect(requiresWritePermission(sql, dialect)).toBe(true);
      expect(isWriteStatement(sql, dialect)).toBe(true);
      // And without a dialect.
      expect(requiresWritePermission(sql)).toBe(true);
    });
  }

  it('Safe Mode sees DML under EXPLAIN ANALYSE', () => {
    expect(isMutatingDmlStatement('EXPLAIN ANALYSE DELETE FROM t', 'postgres')).toBe(true);
    expect(isMutatingDmlStatement('DESC ANALYZE DELETE FROM t', 'mysql')).toBe(true);
    expect(isInsertWriteStatement('EXPLAIN (ANALYSE) INSERT INTO t VALUES (1)', 'postgres')).toBe(true);
    expect(statementVerb('EXPLAIN ANALYSE DELETE FROM t', 'postgres')).toBe('delete');
  });

  const reads: Array<[string, string]> = [
    ['EXPLAIN DELETE FROM t', 'postgres'],
    ['EXPLAIN VERBOSE DELETE FROM t', 'postgres'],
    ['EXPLAIN (FORMAT JSON) DELETE FROM t', 'postgres'],
    ['EXPLAIN (COSTS off, BUFFERS, SETTINGS, GENERIC_PLAN, WAL, SUMMARY, MEMORY, SERIALIZE) DELETE FROM t', 'postgres'],
    ['EXPLAIN ANALYSE SELECT 1', 'postgres'],
    ['EXPLAIN (ANALYSE) SELECT * FROM t', 'postgres'],
    ['EXPLAIN FORMAT=JSON DELETE FROM t', 'mysql'],
    ['DESC t', 'mysql'],
    ['DESCRIBE t', 'mysql'],
    ['DESC ANALYZE SELECT * FROM t', 'mysql'],
    ['EXPLAIN QUERY PLAN DELETE FROM t', 'sqlite'],
  ];
  for (const [sql, dialect] of reads) {
    it(`${dialect}: ${JSON.stringify(sql)} stays a read`, () => {
      expect(sqlStatementCategories(sql, dialect)).toEqual(['read']);
      expect(requiresWritePermission(sql, dialect)).toBe(false);
    });
  }
});
