/**
 * Safe-mode gaps from the 2026-12-07 walks (P1).
 *
 * Statements that change data, other people's sessions or permissions, but
 * start with a verb Safe mode did not list, so the editor ran them without a
 * confirmation: CockroachDB `UPSERT`, MariaDB `SET STATEMENT … FOR <stmt>`,
 * `KILL`, SQL Server `DENY`, CockroachDB `CANCEL`, and a SELECT that calls a
 * side-effect function the server already prices as `ddl`. And a statement
 * that sits wholly in a MySQL executable comment (`/*!50000 DROP TABLE t *\/`)
 * was cut out of the statement the editor sent, so it never ran — nor was it
 * confirmed.
 */
import { describe, expect, it } from 'vitest';
import {
  isMutatingDmlStatement,
  isWriteStatement,
  splitSqlStatements,
  sqlStatementCategories,
} from './sql-splitter.js';
import { implicitCommitReason } from './implicit-commit.js';

describe('Safe mode sees writes that start with a verb it did not list', () => {
  it.each([
    ['cockroachdb', 'UPSERT INTO t (id, a) VALUES (1, 2)'],
    ['mysql', 'KILL 42'],
    ['mysql', 'KILL QUERY 42'],
    ['mariadb', 'KILL HARD CONNECTION 42'],
    ['tidb', 'KILL TIDB 42'],
    ['sqlserver', 'KILL 53'],
    ['clickhouse', "KILL QUERY WHERE query_id = 'x'"],
    ['sqlserver', 'DENY SELECT ON t TO u'],
    ['cockroachdb', "CANCEL SESSION '1'"],
    ['cockroachdb', "CANCEL QUERY '1'"],
    ['cockroachdb', 'CANCEL JOB 1'],
    ['cockroachdb', 'PAUSE JOB 1'],
    ['cockroachdb', 'RESUME JOB 1'],
    ['postgres', 'REASSIGN OWNED BY a TO b'],
    ['mysql', 'FLUSH PRIVILEGES'],
    ['mysql', 'SHUTDOWN'],
    ['sqlserver', 'SHUTDOWN WITH NOWAIT'],
    ['mysql', "INSTALL PLUGIN x SONAME 'x.so'"],
    ['mysql', "PURGE BINARY LOGS TO 'mysql-bin.000010'"],
    ['clickhouse', 'SYSTEM SHUTDOWN'],
    ['sqlserver', "RESTORE DATABASE d FROM DISK = 'x.bak'"],
    ['sqlserver', "BACKUP DATABASE d TO DISK = 'x.bak'"],
    ['oracle', 'FLASHBACK TABLE t TO TIMESTAMP SYSDATE - 1'],
    ['sqlite', "ATTACH DATABASE '/tmp/x.db' AS x"],
  ])('%s: %s', (dialect, sql) => {
    expect(isWriteStatement(sql, dialect)).toBe(true);
    // The server already refuses these to a read-only role.
    expect(sqlStatementCategories(sql, dialect)).not.toEqual(['read']);
  });

  it('leaves reads, transaction control and session settings alone', () => {
    expect(isWriteStatement('SELECT 1', 'postgres')).toBe(false);
    expect(isWriteStatement('BEGIN', 'postgres')).toBe(false);
    expect(isWriteStatement('SET search_path = app', 'postgres')).toBe(false);
    expect(isWriteStatement('SHOW JOBS', 'cockroachdb')).toBe(false);
  });

  it('prices KILL and CANCEL like pg_terminate_backend, and DENY as a grant', () => {
    for (const [dialect, sql] of [['mysql', 'KILL 42'], ['sqlserver', 'KILL 53'], ['cockroachdb', "CANCEL SESSION '1'"]]) {
      expect(sqlStatementCategories(sql!, dialect)).toContain('ddl');
    }
    expect(sqlStatementCategories('DENY SELECT ON t TO u', 'sqlserver')).toEqual(['grant']);
  });

  it('prices UPSERT as a row change, as it does REPLACE', () => {
    expect(sqlStatementCategories('UPSERT INTO t (id) VALUES (1)', 'cockroachdb')).toEqual(['dml']);
  });
});

describe('MariaDB SET STATEMENT … FOR <stmt> is read by the statement it runs', () => {
  const update = 'SET STATEMENT max_statement_time=1 FOR UPDATE t SET a = 1';

  it('Safe mode confirms the inner write', () => {
    expect(isWriteStatement(update, 'mariadb')).toBe(true);
    expect(isMutatingDmlStatement(update, 'mariadb')).toBe(true);
    expect(isWriteStatement('SET STATEMENT max_statement_time=1 FOR DELETE FROM t', 'mariadb')).toBe(true);
    expect(isWriteStatement('SET STATEMENT max_statement_time=1 FOR INSERT INTO t VALUES (1)', 'mariadb')).toBe(true);
    expect(isWriteStatement('SET STATEMENT max_statement_time=1, sql_mode=\'\' FOR ALTER TABLE t ADD c INT', 'mariadb')).toBe(true);
    expect(isWriteStatement('SET STATEMENT max_statement_time=1 FOR SELECT * FROM t', 'mariadb')).toBe(false);
  });

  it('the server gate asks for what the inner statement needs', () => {
    expect(sqlStatementCategories(update, 'mariadb')).toEqual(['dml']);
    expect(sqlStatementCategories('SET STATEMENT max_statement_time=1 FOR GRANT ALL ON *.* TO x', 'mariadb')).toEqual(['grant']);
    expect(sqlStatementCategories('SET STATEMENT max_statement_time=1 FOR DROP TABLE t', 'mariadb')).toEqual(['ddl']);
    expect(sqlStatementCategories('SET STATEMENT max_statement_time=1 FOR SELECT 1', 'mariadb')).toEqual(['read']);
    // A FOR inside a string is not the one that starts the statement.
    expect(sqlStatementCategories("SET STATEMENT sql_mode='FOR' FOR UPDATE t SET a = 1", 'mariadb')).toEqual(['dml']);
  });

  it('a SET STATEMENT with no FOR stays fail-closed', () => {
    expect(sqlStatementCategories('SET STATEMENT max_statement_time=1', 'mariadb')).toEqual(['ddl']);
  });

  it('SET STATEMENT … FOR ALTER commits the open transaction, as the ALTER would', () => {
    expect(implicitCommitReason('mariadb', 'SET STATEMENT max_statement_time=1 FOR ALTER TABLE t ADD c INT')).not.toBeNull();
    expect(implicitCommitReason('mariadb', update)).toBeNull();
  });
});

describe('a statement wholly inside an executable comment is sent where it runs', () => {
  const texts = (sql: string, dialect?: string | readonly string[]) => splitSqlStatements(sql, dialect).map((s) => s.text);

  it.each([
    ['mysql', '/*!50000 DROP TABLE t */'],
    ['mysql', '/*!50000 DROP TABLE t */;'],
    ['mariadb', '/*!50000 DROP TABLE t */'],
    ['mariadb', '/*M! DROP TABLE t */'],
    ['mariadb', '/*M!100000 DROP TABLE t */'],
    ['tidb', '/*!50000 DROP TABLE t */'],
    ['tidb', '/*T! DROP TABLE t */'],
  ])('%s keeps %s as statement text', (dialect, sql) => {
    expect(texts(sql, dialect)[0]?.startsWith('/*')).toBe(true);
  });

  it.each([
    ['mysql', '/*M! DROP TABLE t */'],
    ['mysql', '/*T! DROP TABLE t */'],
    ['mariadb', '/*T! DROP TABLE t */'],
    ['tidb', '/*M! DROP TABLE t */'],
    ['oracle', '/*!50000 DROP TABLE t */'],
    ['postgres', '/*!50000 DROP TABLE t */'],
    ['sqlserver', '/*M! DROP TABLE t */'],
  ])('%s, which does not run %s, drops it as a comment', (dialect, sql) => {
    expect(texts(sql, dialect)).toEqual([]);
  });

  it('drops it when the dialect is unknown, or when any destination would not run it', () => {
    expect(texts('/*!50000 DROP TABLE t */')).toEqual([]);
    expect(texts('/*!50000 DROP TABLE t */ SELECT 1')).toEqual(['SELECT 1']);
    expect(texts('/*!50000 DROP TABLE t */', ['mysql', 'postgres'])).toEqual([]);
    expect(texts('/*!50000 DROP TABLE t */', ['mysql', 'mariadb'])).toEqual(['/*!50000 DROP TABLE t */']);
    expect(texts('/*M! DROP TABLE t */', ['mysql', 'mariadb'])).toEqual([]);
  });

  it('sends no comment-only statement to Oracle', () => {
    expect(texts('SELECT 1 FROM dual; /*! x */; SELECT 2 FROM dual', 'oracle')).toEqual([
      'SELECT 1 FROM dual;',
      'SELECT 2 FROM dual',
    ]);
  });

  it('keeps the comment in front of the statement it leads, where it runs', () => {
    expect(texts('/*!50000 DROP TABLE t */ SELECT 1', 'mysql')).toEqual(['/*!50000 DROP TABLE t */ SELECT 1']);
    expect(texts('SELECT 1; /*!50000 DROP TABLE t */', 'mysql')).toEqual(['SELECT 1;', '/*!50000 DROP TABLE t */']);
    expect(texts('/*!40101 SET NAMES utf8 */;\nSELECT 1;', 'mysql')).toEqual(['/*!40101 SET NAMES utf8 */;', 'SELECT 1;']);
  });

  it('Safe mode and the server gate read the comment’s content where it runs', () => {
    expect(isWriteStatement('/*!50000 DROP TABLE t */', 'mysql')).toBe(true);
    expect(sqlStatementCategories('/*!50000 DROP TABLE t */', 'mysql')).toContain('ddl');
    expect(isWriteStatement('/*M! DROP TABLE t */', 'mariadb')).toBe(true);
    expect(sqlStatementCategories('/*M! DROP TABLE t */', 'mariadb')).toContain('ddl');
    expect(sqlStatementCategories('/*T! DROP TABLE t */', 'tidb')).toContain('ddl');
  });

  it('prices a mysqldump header as the same statement typed plainly', () => {
    for (const plain of [
      'SET NAMES utf8',
      'SET FOREIGN_KEY_CHECKS=0',
      'SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT',
    ]) {
      const dumped = `/*!40101 ${plain} */;`;
      for (const dialect of ['mysql', 'mariadb', 'tidb']) {
        expect(new Set(sqlStatementCategories(dumped, dialect))).toEqual(new Set([...sqlStatementCategories(plain, dialect), 'read']));
        expect(isWriteStatement(dumped, dialect)).toBe(isWriteStatement(plain, dialect));
        expect(implicitCommitReason(dialect, dumped)).toBe(implicitCommitReason(dialect, plain));
      }
    }
  });

  it('still drops plain comments and optimizer hints between statements', () => {
    expect(texts('/* note */ SELECT 1', 'mysql')).toEqual(['SELECT 1']);
    expect(texts('-- a\n/* b */', 'mysql')).toEqual([]);
    expect(texts('/*+ hint */ SELECT 1', 'mysql')).toEqual(['SELECT 1']);
  });
});

describe('Safe mode confirms a read that calls a side-effect function', () => {
  it.each([
    ['postgres', 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity'],
    ['postgres', "SELECT pg_read_file('/etc/passwd')"],
    ['mysql', "SELECT LOAD_FILE('/etc/passwd')"],
    ['sqlserver', "SELECT * FROM OPENROWSET('SQLNCLI', 'x', 'SELECT 1')"],
    ['postgres', "COPY t FROM PROGRAM 'id'"],
  ])('%s: %s', (dialect, sql) => {
    expect(sqlStatementCategories(sql, dialect).some((c) => c !== 'read')).toBe(true);
    expect(isWriteStatement(sql, dialect)).toBe(true);
  });

  it('a plain SELECT stays a read', () => {
    expect(isWriteStatement('SELECT pid FROM pg_stat_activity', 'postgres')).toBe(false);
  });
});
