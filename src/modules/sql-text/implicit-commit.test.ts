/**
 * Fox Schema (@foxschema/sql)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * The implicit-commit rule lives here, dependency-free, so the browser asks the
 * same question the server does before sending a One transaction batch. The
 * full per-engine matrix is in @foxschema/db's dialect-transaction-support
 * test, which reads these through its re-export.
 */
import { describe, expect, it } from 'vitest';
import {
  DDL_AUTOCOMMIT_DIALECTS,
  implicitCommitEndsTransaction,
  implicitCommitReason,
  statementCommitsImplicitly,
} from '../../index.js';

describe('implicit commits, from the browser-safe package', () => {
  it('names the engines whose DDL commits as it runs', () => {
    expect([...DDL_AUTOCOMMIT_DIALECTS].sort()).toEqual(['cockroachdb', 'mariadb', 'mysql', 'oracle', 'tidb']);
  });

  it('gives the reason a statement ends the open transaction', () => {
    expect(implicitCommitReason('mysql', 'CREATE TABLE t (id INT)')).toBe('MySQL commits DDL immediately.');
    expect(implicitCommitReason('mysql', 'UPDATE t SET a = 1')).toBeNull();
    expect(implicitCommitReason('postgres', 'CREATE TABLE t (id INT)')).toBeNull();
    expect(implicitCommitReason('db2', "CALL SYSPROC.ADMIN_CMD('REORG TABLE t')")).toMatch(/ADMIN_CMD/);
    expect(statementCommitsImplicitly('oracle', 'GRANT SELECT ON t TO app')).toBe(true);
  });

  it('knows where the transaction is gone after one', () => {
    expect(implicitCommitEndsTransaction('mysql')).toBe(true);
    expect(implicitCommitEndsTransaction('oracle')).toBe(false);
  });

  it('does not refuse statements that leave the transaction open (review S1)', () => {
    // Oracle: session control, and LOCK TABLE (DML there).
    expect(implicitCommitReason('oracle', "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD'")).toBeNull();
    expect(implicitCommitReason('oracle', 'LOCK TABLE emp IN EXCLUSIVE MODE NOWAIT')).toBeNull();
    expect(implicitCommitReason('oracle', 'ALTER TABLE emp ADD (x NUMBER)')).toBe('Oracle commits DDL immediately.');
    // MySQL family: CREATE / DROP TEMPORARY TABLE are exempt; ALTER on one is not, nor LOCK TABLES.
    expect(implicitCommitReason('mysql', 'CREATE TEMPORARY TABLE t (id INT)')).toBeNull();
    expect(implicitCommitReason('mysql', '/* scratch */ DROP TEMPORARY TABLE IF EXISTS t')).toBeNull();
    expect(implicitCommitReason('mariadb', 'CREATE OR REPLACE TEMPORARY TABLE t (id INT)')).toBeNull();
    expect(implicitCommitReason('tidb', 'CREATE TEMPORARY TABLE t (id INT)')).toBeNull();
    expect(implicitCommitReason('mysql', 'ALTER TABLE t ADD COLUMN x INT')).toBe('MySQL commits DDL immediately.');
    expect(implicitCommitReason('mysql', 'LOCK TABLES t WRITE')).not.toBeNull();
    expect(implicitCommitReason('mysql', 'DROP TABLE t')).not.toBeNull();
  });

  it('says what SET autocommit does instead of calling it DDL', () => {
    expect(implicitCommitReason('mysql', 'SET autocommit = 1')).toMatch(/^SET autocommit = 1 commits the open transaction/);
    expect(implicitCommitReason('mysql', 'SET SESSION autocommit = ON')).toMatch(/^SET autocommit = 1 commits/);
    expect(implicitCommitReason('mysql', 'SET autocommit = 0')).toMatch(/^SET autocommit = 0 commits nothing/);
    expect(implicitCommitReason('mysql', 'SET autocommit = 0')).not.toMatch(/DDL/);
    expect(implicitCommitReason('mysql', "SET @x = 'autocommit'")).toBeNull();
  });

  it('reads a SQL Server cell as the batch it is', () => {
    // `IF … BEGIN …; END` splits into a cell that is only END: a block end, not a COMMIT.
    expect(implicitCommitReason('sqlserver', 'IF @x = 1 BEGIN UPDATE t SET a = 1; END')).toBeNull();
    expect(implicitCommitReason('sqlserver', 'IF @x = 1\nBEGIN\n  UPDATE t SET a = 1;\n  DELETE FROM u;\nEND;')).toBeNull();
    // No `;` needed between statements: the COMMIT is its own statement.
    expect(implicitCommitReason('sqlserver', 'UPDATE t SET a = 1 COMMIT')).toBe('COMMIT ends the open transaction.');
    // PostgreSQL's END is COMMIT.
    expect(implicitCommitReason('postgres', 'END')).toBe('END ends the open transaction.');
  });
});
