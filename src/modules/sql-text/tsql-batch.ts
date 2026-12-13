/**
 * Fox Schema (@foxschema/sql)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * The statements of a T-SQL batch that no `;` separates.
 *
 * SQL Server does not need a `;` between statements: `SELECT 1 AS a DELETE
 * FROM dbo.t SELECT 2` is three statements, and the mssql driver sends the
 * whole text as one batch. A classifier that splits only on `;` read that as
 * one SELECT — a read — and let a Viewer delete rows.
 *
 * This is a scanner, not a parser. It walks a statement (in the canonical
 * form `sql-readings.ts` writes, so strings, names and comments are already
 * opaque) and cuts it before every word at paren depth 0 that can start a
 * T-SQL statement, unless the statement it is in owns that word: the SET of
 * an UPDATE, MERGE's `THEN DELETE`, `INSERT … SELECT`, `ON DELETE CASCADE`,
 * a GRANT's permission list, `OFFSET … FETCH NEXT`, and so on.
 *
 * It fails closed. A word it cannot place cuts the statement, so a legitimate
 * statement it misreads costs one extra statement and the permission that
 * statement's verb needs — never a hidden write passing as a read. The
 * exceptions are only words SQL Server cannot accept as the end of a
 * statement: where the exception is wrong, the server rejects the batch, and
 * a batch that does not compile runs nothing.
 */
import { isTrivia, sqlTokens, type SqlTokenOptions } from './sql-tokens.js';
import { DIALECTS, dialectFamily } from '../../providers/provider-settings.js';

/** Canonical text has no comments; `"n"` and `'s'` read as strings either way. */
const TOKENS: SqlTokenOptions = { hashComments: false, stringPrefixes: false };

/** Words that start a T-SQL statement. SELECT is here too: a second SELECT is a second statement. */
const STARTERS = new Set([
  'select', 'insert', 'update', 'delete', 'merge', 'truncate', 'bulk',
  'create', 'alter', 'drop', 'grant', 'revoke', 'deny',
  'exec', 'execute', 'declare', 'set', 'use',
  'begin', 'commit', 'rollback', 'save',
  'if', 'while', 'return', 'break', 'continue', 'goto', 'waitfor',
  'backup', 'restore', 'dbcc', 'kill', 'shutdown', 'reconfigure', 'checkpoint',
  'print', 'raiserror', 'open', 'fetch', 'close', 'deallocate',
  'readtext', 'writetext', 'updatetext', 'setuser', 'revert', 'receive',
]);

/**
 * Words that start a statement only before a given word — `SEND ON
 * CONVERSATION`, `MOVE|GET|END CONVERSATION`, `ENABLE|DISABLE TRIGGER` — and
 * are an ordinary word (an alias, `END` of a CASE) everywhere else.
 */
const STARTS_BEFORE: ReadonlyMap<string, string> = new Map([
  ['send', 'on'],
  ['move', 'conversation'],
  ['get', 'conversation'],
  ['end', 'conversation'],
  ['enable', 'trigger'],
  ['disable', 'trigger'],
]);

/** Routine bodies are stored, not run: everything after `CREATE PROCEDURE p AS` is the body. */
const ROUTINES = new Set(['procedure', 'proc', 'function', 'trigger']);

/** A dialect whose driver sends text as a T-SQL batch — or one we cannot name, which might. */
export function readsAsTsqlBatch(dialect?: string): boolean {
  const d = (dialect ?? '').toLowerCase();
  if (!(DIALECTS as readonly string[]).includes(d)) return true;
  return dialectFamily(d) === 'sqlserver';
}

interface Token {
  /** Lowercased word or punctuation; `'s'` for a string, `"n"` for a quoted name. */
  v: string;
  word: boolean;
  start: number;
}

/** What the statement being scanned has seen, for the words it may own. */
interface Statement {
  lead: string;
  /** GRANT / REVOKE / DENY: past the permission list (ON, TO or FROM seen). */
  pastPermissions: boolean;
  /** INSERT: its SELECT / VALUES / EXEC source has started. */
  sourceSeen: boolean;
  /** The next SET belongs to an UPDATE (or ON DELETE SET NULL) just read. */
  pendingSet: boolean;
}

function statement(lead: string, next: string): Statement {
  return { lead, pastPermissions: false, sourceSeen: false, pendingSet: lead === 'update' && next !== 'statistics' };
}

function tokensOf(text: string): Token[] {
  const out: Token[] = [];
  for (const t of sqlTokens(text, TOKENS)) {
    if (isTrivia(t)) continue;
    const raw = text.slice(t.start, t.end);
    out.push({ v: t.kind === 'word' ? raw.toLowerCase() : t.kind === 'punct' ? raw : raw.startsWith('"') ? '"n"' : "'s'", word: t.kind === 'word', start: t.start });
  }
  return out;
}

/**
 * `text` — one `;`-free statement in canonical form — cut into the T-SQL
 * statements it holds. One element when it holds one.
 */
export function tsqlBatchStatements(text: string): string[] {
  const toks = tokensOf(text);
  const leadAt = toks.findIndex((t) => t.word);
  if (leadAt < 0) return [text];
  const v = (i: number) => toks[i]?.v ?? '';

  const lead = v(leadAt);
  // CREATE [OR ALTER] PROCEDURE … / ALTER FUNCTION …: the rest is a stored body.
  if (lead === 'create' || lead === 'alter') {
    const kind = lead === 'create' && v(leadAt + 1) === 'or' ? v(leadAt + 3) : v(leadAt + 1);
    if (ROUTINES.has(kind)) return [text];
  }

  const cuts: number[] = [];
  let cur = statement(lead, v(leadAt + 1));
  let inCtes = lead === 'with';
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.v === '(') depth++;
    else if (t.v === ')') depth = Math.max(0, depth - 1);
    if (i <= leadAt || depth > 0 || !t.word) continue;
    const w = t.v;
    const starts = STARTERS.has(w) || STARTS_BEFORE.get(w) === v(i + 1);
    if (!starts) {
      if (w === 'on' || w === 'to' || w === 'from') cur.pastPermissions = true;
      if (w === 'values' || w === 'default') cur.sourceSeen = true;
      continue;
    }
    // `WITH a AS (…), b AS (…) UPDATE …`: the first verb after the CTEs is the statement's own.
    if (inCtes) {
      inCtes = false;
      cur = statement(w, v(i + 1));
      continue;
    }
    if (owns(cur, w, v(i - 2), v(i - 1), v(i + 1), v(i + 2))) {
      if (w === 'select' || w === 'exec' || w === 'execute') cur.sourceSeen = true;
      continue;
    }
    cuts.push(t.start);
    cur = statement(w, v(i + 1));
  }
  if (cuts.length === 0) return [text];
  const out: string[] = [];
  let from = 0;
  for (const at of cuts) {
    out.push(text.slice(from, at).trim());
    from = at;
  }
  out.push(text.slice(from).trim());
  return out.filter((s) => s.length > 0);
}

/**
 * True when `w` — a word that can start a statement — belongs to `cur`
 * instead. `prev2 prev w next next2` are the tokens around it.
 */
function owns(cur: Statement, w: string, prev2: string, prev: string, next: string, next2: string): boolean {
  // `@update`, `#delete`, `x.delete`: part of a name.
  if (prev === '@' || prev === '%' || prev === '.') return true;
  const lead = cur.lead;
  // GRANT SELECT, INSERT, EXECUTE, CREATE TABLE, ALTER … ON / TO: the permission list.
  if ((lead === 'grant' || lead === 'revoke' || lead === 'deny') && !cur.pastPermissions) return true;
  const ddl = lead === 'create' || lead === 'alter';
  // ALTER TABLE t ADD CONSTRAINT … ON DELETE CASCADE | SET NULL | SET DEFAULT | NO ACTION.
  const fkAction =
    ddl &&
    prev === 'on' &&
    (next === 'cascade' || (next === 'set' && (next2 === 'null' || next2 === 'default')) || (next === 'no' && next2 === 'action'));
  switch (w) {
    case 'select':
      return (
        prev === 'union' || prev === 'all' || prev === 'except' || prev === 'intersect' || prev === 'as' || prev === 'for' ||
        (lead === 'insert' && !cur.sourceSeen)
      );
    case 'insert':
      return (prev === 'for' && ddl) || prev === 'bulk' || (prev === 'then' && lead === 'merge');
    case 'update':
    case 'delete': {
      // FOR UPDATE: a cursor's, or a row lock. FOR DELETE only in CREATE POLICY and the like.
      const own =
        (prev === 'for' && (w === 'update' || ddl)) ||
        (prev === 'then' && lead === 'merge') ||
        fkAction ||
        // MySQL ON DUPLICATE KEY UPDATE, Postgres FOR NO KEY UPDATE.
        (w === 'update' && prev === 'key' && (prev2 === 'duplicate' || prev2 === 'no')) ||
        // Postgres CREATE TEMP TABLE … ON COMMIT DELETE ROWS.
        (w === 'delete' && lead === 'create' && prev === 'commit' && prev2 === 'on') ||
        // ClickHouse mutations: ALTER TABLE t DELETE WHERE …, ALTER TABLE t UPDATE c = 1 WHERE ….
        (lead === 'alter' && (w === 'delete' ? next === 'where' : next2 === '='));
      // MERGE … THEN UPDATE SET, ON DELETE SET NULL: that SET is theirs.
      if (own && ((w === 'update' && prev === 'then') || (fkAction && next === 'set'))) cur.pendingSet = true;
      return own;
    }
    case 'set':
      if (cur.pendingSet || lead === 'alter') {
        cur.pendingSet = false;
        return true;
      }
      return false;
    case 'alter':
      return prev === 'or' || lead === 'alter';
    case 'drop':
      return lead === 'alter' || (lead === 'create' && prev === 'commit' && prev2 === 'on');
    case 'enable':
    case 'disable':
      return lead === 'alter';
    case 'if':
      // DROP TABLE IF EXISTS, ALTER TABLE t DROP COLUMN IF EXISTS.
      return (ddl || lead === 'drop') && (next === 'exists' || next === 'not');
    case 'merge':
      // INNER MERGE JOIN; ALTER PARTITION FUNCTION … MERGE RANGE.
      return next === 'join' || (lead === 'alter' && next === 'range');
    case 'commit':
      return lead === 'create' && prev === 'on';
    case 'rollback':
      // ALTER DATABASE d SET SINGLE_USER WITH ROLLBACK IMMEDIATE.
      return lead === 'alter' && prev === 'with';
    case 'grant':
      // … WITH GRANT OPTION.
      return prev === 'with';
    case 'fetch':
      // OFFSET n ROWS FETCH NEXT m ROWS ONLY — not a cursor's FETCH NEXT FROM c.
      return (next === 'next' || next === 'first') && next2 !== 'from';
    case 'use':
      // MySQL index hints: USE INDEX (…), USE KEY (…).
      return next === 'index' || next === 'key';
    case 'revert':
      // EXECUTE AS USER = 'u' WITH NO REVERT.
      return prev === 'no' && (lead === 'exec' || lead === 'execute');
    default:
      return false;
  }
}
