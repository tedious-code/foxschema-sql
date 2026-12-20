/**
 * Fox Schema (@foxschema/sql)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * Which statements make an open transaction's work permanent: DDL on the
 * engines whose DDL commits as it runs, transaction control, Db2's ADMIN_CMD.
 *
 * Pure text rules with no driver behind them, so they live here rather than in
 * @foxschema/db: the SQL editor in the browser asks the same question before
 * it sends a One transaction batch as the server does when it refuses one, and
 * a failed migration asks it before claiming "the target is unchanged".
 * `@foxschema/db`'s dialect-transaction-support re-exports them.
 */
import { PROVIDER_SETTINGS, dialectHasTransactions } from '../../providers/provider-settings.js';
import {
  categoriesBySyntax,
  firstKeyword,
  isTransactionControl,
  peelSetStatement,
  splitSqlStatements,
  statementsSentByAnyReading,
  stripSqlStringsAndComments,
} from './sql-splitter.js';
import { readsAsTsqlBatch } from './tsql-batch.js';

/**
 * Engines that roll back DML but not DDL. Redis, MongoDB and ClickHouse are
 * not here: they roll back neither, and their settings say so.
 *
 * Keyed by the lower-cased dialect name, matching how callers name engines.
 */
export const DDL_AUTOCOMMIT_DIALECTS: ReadonlySet<string> = new Set([
  // DDL auto-commits as each statement runs, so ROLLBACK after a mid-plan
  // failure leaves the earlier CREATE/ALTER/DROP applied. DML is unaffected.
  'mysql',
  'mariadb',
  'tidb',
  'oracle',

  // CockroachDB advertises transactional DDL and was trusted for it. It does
  // not deliver, and the server says so out loud — on v26.3.0
  // `autocommit_before_ddl` defaults to `on`:
  //
  //     BEGIN
  //     NOTICE: auto-committing transaction before processing DDL due to
  //             autocommit_before_ddl setting
  //     ...
  //     COMMIT
  //     WARNING: there is no transaction in progress   (SQLSTATE 25P01)
  //
  // Every DDL statement commits on its own and the explicit transaction is gone
  // before the second one runs, so by the time anything fails there is nothing
  // left to roll back.
  //
  // Measured, not inferred: the e2e compare plan for demo_a → demo_b is 18
  // statements. Statement 18 fails ("cannot alter type of column qty because
  // view v_order_summary depends on it"), and demo_b.order_items.qty — DEFAULT
  // 0 in the seed — comes back with no default at all, left that way by the
  // DROP DEFAULT the plan runs first. ROLLBACK returned without error and the
  // column stayed changed, under a banner reading "All changes were rolled
  // back — the target is unchanged".
  'cockroachdb',
]);

/**
 * Statements that never commit on their own, even where DDL does. The
 * classifier files them under `ddl` because it fails closed on any verb it
 * does not know, which is right for permissions and wrong here: refusing
 * `SAVEPOINT s1` or `SET @x = 1` in One transaction on MySQL would be noise.
 * `ROLLBACK TO SAVEPOINT` stays inside the transaction; a plain ROLLBACK is
 * transaction control and handled before this list is read.
 */
const NEVER_COMMITS = new Set(['savepoint', 'release', 'rollback', 'use']);

/** `CALL [SYSPROC.]ADMIN_CMD(` — Db2's way to run a CLP command over SQL. */
// eslint-disable-next-line security/detect-unsafe-regex -- anchored, bounded optional groups with no nested quantifiers
const DB2_ADMIN_CMD = /^\s*CALL\s+(?:"?SYSPROC"?\s*\.\s*)?"?ADMIN_CMD"?\s*\(/i;

function label(key: string): string {
  return PROVIDER_SETTINGS[key]?.label ?? key;
}

/**
 * Why running `sql` on `dialect` makes the open transaction's work permanent,
 * or `null` when it does not.
 *
 * The question behind both "One transaction" in the SQL editor and the
 * "rolled back — the target is unchanged" claim after a failed migration:
 * once a statement like this has run, ROLLBACK can no longer undo what came
 * before it. Three ways that happens:
 *
 * - The engine has no transaction to hold anything back (ClickHouse, Redis,
 *   MongoDB): every statement is permanent as it runs.
 * - DDL commits as it runs ({@link DDL_AUTOCOMMIT_DIALECTS}): MySQL, MariaDB and TiDB
 *   commit before and after the statement, Oracle likewise, CockroachDB under
 *   its default `autocommit_before_ddl = on`. A statement the classifier
 *   cannot prove harmless (CALL, a PL/SQL block) counts, since it may run DDL.
 * - A statement that commits whatever the engine: `COMMIT`, `BEGIN`/`START
 *   TRANSACTION` (MySQL commits the open transaction first), and Db2's
 *   `CALL SYSPROC.ADMIN_CMD(…)` — `REORG TABLE`, which the Db2 dialect emits
 *   after column changes, commits the unit of work.
 *
 * `sql` may hold several statements; any one of them is enough.
 */
export function implicitCommitReason(dialect: string, sql: string): string | null {
  const key = dialect.trim().toLowerCase();
  const name = label(key);
  if (!dialectHasTransactions(key)) {
    return `${name} has no transaction here, so every statement is permanent as it runs.`;
  }
  for (const statement of statementsOf(sql, key)) {
    // MariaDB `SET STATEMENT … FOR ALTER …` commits as the ALTER does.
    const text = peelSetStatement(statement) ?? statement;
    const keyword = firstKeyword(text);
    if (!keyword) continue;
    if (isTransactionControl(text)) {
      if (keyword === 'rollback') continue;
      // In T-SQL a bare BEGIN opens a block and END closes it (`IF … BEGIN
      // UPDATE …; END` splits into a cell that is only `END`); the
      // transaction statements are BEGIN TRAN and COMMIT.
      if (readsAsTsqlBatch(key) && (keyword === 'end' || (keyword === 'begin' && leadingWords(text, 2).length === 1))) continue;
      return `${keyword.toUpperCase()} ends the open transaction.`;
    }
    if (key === 'db2' && DB2_ADMIN_CMD.test(text)) {
      return 'Db2 commits the open unit of work when SYSPROC.ADMIN_CMD runs (REORG TABLE, RUNSTATS …).';
    }
    if (!DDL_AUTOCOMMIT_DIALECTS.has(key) || NEVER_COMMITS.has(keyword)) continue;
    if (keyword === 'set') {
      // MySQL's `SET autocommit = …` changes the commit mode; every other SET leaves the transaction alone.
      const autocommit = autocommitReason(text);
      if (autocommit) return autocommit;
      continue;
    }
    if (leavesTransactionOpen(key, text)) continue;
    // By syntax: a side-effect read (`SELECT LOAD_FILE(…)`) or a file load
    // needs schema power to run, but commits nothing.
    const categories = categoriesBySyntax(text, key);
    if (categories.includes('ddl') || categories.includes('grant')) {
      return key === 'cockroachdb'
        ? `${name} commits DDL immediately (autocommit_before_ddl is on by default).`
        : `${name} commits DDL immediately.`;
    }
  }
  return null;
}

/**
 * The statements of `sql` as `dialect` runs them. Cells split on `;`; on SQL
 * Server a cell is a batch, and `UPDATE t SET a = 1 COMMIT` is two statements
 * there — the second one commits.
 */
function statementsOf(sql: string, dialect: string): string[] {
  const cells = splitSqlStatements(sql).map((s) => s.text);
  return readsAsTsqlBatch(dialect) ? cells.flatMap((cell) => statementsSentByAnyReading(cell, dialect)) : cells;
}

/** The first `count` code words of `text`, lower-cased, past comments. */
function leadingWords(text: string, count: number): string[] {
  return stripSqlStringsAndComments(text).replace(/;/g, ' ').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, count);
}

/**
 * Statements the classifier files under DDL that do not commit on this
 * engine: Oracle's ALTER SESSION (session control) and LOCK TABLE (DML
 * there); MySQL's CREATE / DROP TEMPORARY TABLE, which the manual exempts
 * from the implicit commit (ALTER TABLE or CREATE INDEX on a temporary
 * table still commits). MySQL's LOCK TABLES does commit, so it is not here.
 */
function leavesTransactionOpen(dialect: string, text: string): boolean {
  const words = leadingWords(text, 5);
  if (dialect === 'oracle') {
    return (words[0] === 'alter' && words[1] === 'session') || (words[0] === 'lock' && words[1] === 'table');
  }
  if (dialect === 'mysql' || dialect === 'mariadb' || dialect === 'tidb') {
    if (words[0] === 'drop') return words[1] === 'temporary' && words[2] === 'table';
    if (words[0] !== 'create') return false;
    // MariaDB: CREATE OR REPLACE TEMPORARY TABLE.
    const rest = words[1] === 'or' && words[2] === 'replace' ? words.slice(3) : words.slice(1);
    return rest[0] === 'temporary' && rest[1] === 'table';
  }
  return false;
}

/**
 * Why `SET … autocommit = …` affects the open transaction, or null when the
 * SET does not name autocommit. Turning it on (1, ON, TRUE, DEFAULT) commits
 * the open transaction; turning it off commits nothing but changes how the
 * session commits from then on, past the end of this run.
 */
function autocommitReason(text: string): string | null {
  const stripped = stripSqlStringsAndComments(text);
  if (!/\bautocommit\b/i.test(stripped)) return null;
  const value = /\bautocommit\s*:?=\s*([A-Za-z0-9_]+)/i.exec(stripped)?.[1]?.toLowerCase();
  if (value === '0' || value === 'off' || value === 'false') {
    return 'SET autocommit = 0 commits nothing, but it changes how the session commits: the statements after it stay open until a COMMIT, past the end of this run.';
  }
  return 'SET autocommit = 1 commits the open transaction, and every statement after it commits as it runs.';
}

/**
 * Engines where an implicit commit also ends the transaction the caller
 * opened, so every statement after it commits as it runs. MySQL, MariaDB and
 * TiDB fall back to the session's autocommit; CockroachDB answers a later
 * COMMIT with "there is no transaction in progress". Oracle and Db2 are not
 * here: the next statement starts a new transaction that ROLLBACK still undoes.
 */
const IMPLICIT_COMMIT_ENDS_TRANSACTION: ReadonlySet<string> = new Set(['mysql', 'mariadb', 'tidb', 'cockroachdb']);

/** True when, after an implicit commit, nothing later in the run can be rolled back. */
export function implicitCommitEndsTransaction(dialect: string): boolean {
  const key = dialect.trim().toLowerCase();
  return !dialectHasTransactions(key) || IMPLICIT_COMMIT_ENDS_TRANSACTION.has(key);
}

/** True when running `sql` makes earlier work in the transaction permanent. */
export function statementCommitsImplicitly(dialect: string, sql: string): boolean {
  return implicitCommitReason(dialect, sql) !== null;
}
