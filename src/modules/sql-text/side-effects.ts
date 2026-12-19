/**
 * Fox Schema (@foxschema/sql)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * Statements that act outside the rows they read, though their verb is a read
 * or a plain data load.
 *
 * `SELECT pg_terminate_backend(pid) FROM pg_stat_activity` starts with SELECT
 * and kills every session on the server. So do reading a server file
 * (`pg_read_file`, `LOAD_FILE`, ClickHouse `file()`, DuckDB `read_text`),
 * running a program (`COPY … PROGRAM`, `xp_cmdshell` through `OPENROWSET`,
 * ClickHouse `executable()`), reaching another server (`dblink`,
 * `OPENQUERY`, `UTL_HTTP`, `url()`, `remote()`), or changing the server's
 * settings (`set_config`, `pg_reload_conf`). A Viewer may run reads; none of
 * these is one.
 *
 * The classifier prices them as `ddl` on top of what their verb needs
 * (`sql-splitter.ts`): the bucket CALL / EXEC / DO already land in, which
 * run the same procedures by name. A read-only role holds none of it.
 *
 * Fail-closed by name. A function call is a name (optionally schema- or
 * package-qualified, quoted or not) followed by `(`; the name decides, case-
 * insensitively, by the dialect's list. A dialect this file cannot name gets
 * every list. A column or table that happens to be called `file` or `url` is
 * not followed by `(` — and a table name after INTO / TABLE / REFERENCES
 * (`INSERT INTO url (a) …`) is not a call.
 *
 * The scan reads the text as written, once per way the dialect can lex it, so
 * a quoted name (`"pg_read_file"(…)`) is seen, and a comment or string that
 * only looks like a call is not. A function body Fox cannot see (a user
 * function that calls one of these) is the read-only session's job
 * (packages/server, sql-editor).
 */
import { dialectFamily } from '../../providers/provider-settings.js';
import { isTrivia, sqlTokens, type SqlToken } from './sql-tokens.js';
import { rememberRead, sqlReadingsFor } from './sql-readings.js';

interface Rules {
  /** Function names (last part of the call), lower-case. */
  names?: readonly string[];
  /** Function-name prefixes. */
  prefixes?: readonly string[];
  /**
   * Package or schema qualifiers whose every member counts (`UTL_HTTP.request`,
   * `crdb_internal.force_panic`): exact names or `prefix*`.
   */
  qualifiers?: readonly string[];
  /** Members of `qualifiers` that read only: `DBMS_METADATA.GET_DDL`. */
  readOnlyQualifiers?: readonly string[];
  /** Member-name prefixes under a qualifier that read only (Db2 `SYSPROC.MON_GET_…`). */
  readOnlyMembers?: Record<string, readonly string[]>;
  /** DuckDB: `FROM 'file.csv'` and `FROM "dir/file.parquet"` read a file on the host. */
  fileAsTable?: boolean;
}

const POSTGRES: Rules = {
  names: [
    // Other sessions and the server itself.
    'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'pg_rotate_logfile', 'pg_rotate_logfile_old',
    'pg_promote', 'pg_switch_wal', 'pg_switch_xlog', 'pg_create_restore_point',
    'pg_start_backup', 'pg_stop_backup', 'pg_backup_start', 'pg_backup_stop',
    'pg_wal_replay_pause', 'pg_wal_replay_resume', 'pg_xlog_replay_pause', 'pg_xlog_replay_resume',
    'pg_log_backend_memory_contexts', 'pg_import_system_collations', 'pg_notify',
    // Replication slots and origins: creating, dropping or consuming one changes the server.
    'pg_create_physical_replication_slot', 'pg_create_logical_replication_slot', 'pg_drop_replication_slot',
    'pg_copy_physical_replication_slot', 'pg_copy_logical_replication_slot', 'pg_replication_slot_advance',
    'pg_logical_slot_get_changes', 'pg_logical_slot_get_binary_changes', 'pg_logical_emit_message',
    // Server files (and adminpack).
    'pg_read_file', 'pg_read_binary_file', 'pg_stat_file', 'pg_file_write', 'pg_file_rename', 'pg_file_unlink',
    'pg_file_sync', 'pg_logdir_ls',
    // Large objects: lo_import / lo_export read and write server files; the rest write.
    'lo_import', 'lo_export', 'lo_unlink', 'lo_create', 'lo_creat', 'lo_from_bytea', 'lo_put', 'lowrite',
    'lo_truncate', 'lo_truncate64',
    // Settings: set_config('default_transaction_read_only', 'off', …) would undo the read-only session.
    'set_config',
    // Run the SQL in their string argument: query_to_xml*, ts_stat / ts_rewrite,
    // tablefunc's crosstab* and connectby, pg_background. (table_to_xml and
    // cursor_to_xml take a table or an open cursor, not SQL.)
    'query_to_xml', 'query_to_xmlschema', 'query_to_xml_and_xmlschema', 'ts_stat', 'ts_rewrite', 'connectby',
    // Sequences: a write.
    'nextval', 'setval',
  ],
  prefixes: ['pg_ls_', 'pg_stat_reset', 'pg_stat_statements_reset', 'pg_replication_origin_', 'dblink', 'crosstab', 'pg_background_'],
  // CockroachDB's internal builtins include force_panic, unsafe_upsert_descriptor and friends;
  // pg_cron's cron.schedule runs SQL from a string later.
  qualifiers: ['crdb_internal', 'cron'],
};

const SQLSERVER: Rules = {
  names: [
    'openquery', 'openrowset', 'opendatasource',
    // Server files.
    'fn_xe_file_target_read_file', 'fn_get_audit_file', 'fn_trace_gettable',
    'dm_os_enumerate_filesystem', 'dm_os_file_exists',
  ],
  // xp_cmdshell, xp_dirtree, xp_regwrite …; OLE automation (sp_OACreate …).
  prefixes: ['xp_', 'sp_oa'],
};

/** Packages that hold side-effect-free functions only (Oracle; Db2's compatibility modules). */
const READ_ONLY_PACKAGES = [
  'dbms_metadata', 'dbms_xplan', 'dbms_lob', 'dbms_random', 'dbms_assert', 'dbms_rowid', 'dbms_crypto',
  'dbms_obfuscation_toolkit', 'dbms_utility', 'dbms_db_version', 'dbms_standard',
];

const ORACLE: Rules = {
  // UTL_HTTP / UTL_TCP / UTL_SMTP / UTL_INADDR reach the network, UTL_FILE the server's files,
  // DBMS_JAVA.RUNJAVA the OS, DBMS_PIPE / DBMS_LDAP / DBMS_XMLGEN act or run SQL.
  readOnlyQualifiers: READ_ONLY_PACKAGES,
  // HTTPURITYPE('http://…').getclob() and HTTPURITYPE.CREATEURI(…) fetch a URL.
  names: ['httpuritype'],
  qualifiers: ['utl_*', 'dbms_*', 'httpuritype'],
};

const DB2: Rules = {
  names: ['admin_cmd'],
  qualifiers: ['utl_*', 'dbms_*', 'sysproc'],
  readOnlyQualifiers: READ_ONLY_PACKAGES,
  // The monitoring table functions under SYSPROC only read.
  readOnlyMembers: {
    sysproc: [
      'mon_get_', 'mon_format_', 'env_get_', 'admin_get_', 'admin_list_', 'snap_get_', 'snapshot_', 'wlm_get_', 'pd_get_',
      'auth_list_', 'auth_get_',
    ],
  },
};

const MYSQL: Rules = {
  // LOAD_FILE reads a server file; sys_exec / sys_eval are the lib_mysqludf_sys
  // functions that run a shell command (sys_get / sys_set read and set its environment).
  names: ['load_file', 'sys_exec', 'sys_eval', 'sys_get', 'sys_set'],
};

const SQLITE: Rules = {
  // A native extension; the fileio extension's file access; fts3_tokenizer takes a pointer.
  names: ['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer'],
};

const CLICKHOUSE: Rules = {
  names: [
    'url', 'urlcluster', 'file', 'filecluster', 'executable', 'executablepool',
    's3', 's3cluster', 'gcs', 'cosn', 'oss', 'hdfs', 'hdfscluster', 'azureblobstorage', 'azureblobstoragecluster',
    'remote', 'remotesecure', 'mysql', 'postgresql', 'jdbc', 'odbc', 'mongodb', 'redis', 'sqlite',
  ],
  prefixes: ['iceberg', 'deltalake', 'hudi'],
};

const DUCKDB: Rules = {
  // DuckDB runs inside the Fox server: these read (or reach out from) the server's own host.
  names: [
    'read_text', 'read_blob', 'glob', 'sniff_csv', 'parquet_scan', 'parquet_metadata', 'parquet_schema',
    'parquet_file_metadata', 'parquet_kv_metadata', 'st_read', 'getenv', 'load_aws_credentials',
    'iceberg_scan', 'iceberg_metadata', 'iceberg_snapshots', 'delta_scan',
    // Run the SQL (or read the table) named in their string argument.
    'query', 'query_table',
  ],
  prefixes: ['read_csv', 'read_parquet', 'read_json', 'read_ndjson', 'read_xlsx', 'sqlite_', 'postgres_', 'mysql_'],
  fileAsTable: true,
};

const BY_FAMILY: Record<string, Rules> = {
  postgres: POSTGRES,
  sqlserver: SQLSERVER,
  oracle: ORACLE,
  db2: DB2,
  mysql: MYSQL,
  sqlite: SQLITE,
  clickhouse: CLICKHOUSE,
  duckdb: DUCKDB,
};

/** Dialects that run no SQL of their own here (`parseSqlSubset`): nothing to call. */
const NO_FUNCTIONS = new Set(['redis', 'mongodb']);

/**
 * The words before a name that make it a table name with a column list, not a
 * call: `INSERT INTO url (a)`, `CREATE TABLE file (…)`, `REFERENCES url (id)`,
 * a first CTE `WITH file (a) AS (…)`. Not ON: `JOIN t ON
 * pg_terminate_backend(1)` is a call.
 */
const NOT_A_CALL_AFTER = new Set(['into', 'table', 'view', 'index', 'references', 'exists', 'copy', 'with', 'recursive']);

/** Never a table name, so a call even after INTO: `INSERT INTO OPENQUERY(lnk, '…') VALUES (1)` writes on the linked server. */
const ALWAYS_A_CALL = new Set(['openquery', 'openrowset', 'opendatasource']);

/** DuckDB: a FROM list ends at these words; a string or file name in it is a replacement scan. */
const FROM_LIST_ENDS = new Set([
  'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'QUALIFY', 'WINDOW', 'UNION', 'INTERSECT', 'EXCEPT',
  'SELECT', 'RETURNING', 'SET', 'VALUES', 'USING_SAMPLE',
]);
/** DuckDB verbs that take a table, and so a file: `DESCRIBE 'x.csv'`, `SUMMARIZE 'x.parquet'`. */
const TABLE_VERBS = new Set(['FROM', 'JOIN', 'DESCRIBE', 'DESC', 'SUMMARIZE', 'SHOW']);
/** A quoted name DuckDB would read as a file: a path, or a data-file extension. `"my.table"` is a name. */
const FILE_NAME = /[/\\:]|\.(?:csv|tsv|txt|parquet|json|jsonl|ndjson|xlsx|arrow|avro|gz|zst|db|duckdb|sqlite)$/i;

function rulesFor(dialect?: string): readonly Rules[] {
  const key = (dialect ?? '').trim().toLowerCase();
  if (NO_FUNCTIONS.has(key)) return [];
  const own = BY_FAMILY[dialectFamily(key)];
  return own ? [own] : Object.values(BY_FAMILY);
}

function matches(pattern: string, name: string): boolean {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

/** The side-effect function `parts` (a qualified call, lower-case) names under `rules`, or null. */
function ruleHit(parts: readonly string[], rules: Rules): string | null {
  const fn = parts[parts.length - 1]!;
  if (rules.names?.includes(fn)) return parts.join('.');
  if (rules.prefixes?.some((p) => fn.startsWith(p))) return parts.join('.');
  // Any qualifier — `UTL_HTTP.REQUEST`, `SYS.UTL_HTTP.REQUEST`, `SYSPROC.ADMIN_CMD`.
  for (let i = 0; i < parts.length - 1; i++) {
    const qualifier = parts[i]!;
    if (!rules.qualifiers?.some((q) => matches(q, qualifier))) continue;
    if (rules.readOnlyQualifiers?.includes(qualifier)) continue;
    const member = parts[i + 1]!;
    if (rules.readOnlyMembers?.[qualifier]?.some((p) => member.startsWith(p))) continue;
    return parts.join('.');
  }
  return null;
}

/** A word's or quoted name's text: `"pg_read_file"` → `pg_read_file`, `[xp_cmdshell]` → `xp_cmdshell`. */
function nameOf(text: string, token: SqlToken): string {
  const raw = text.slice(token.start, token.end);
  if (token.kind === 'word') return raw.toLowerCase();
  const inner = raw.slice(token.open.length, token.close ? raw.length - token.close.length : raw.length);
  return (token.close ? inner.split(token.close + token.close).join(token.close) : inner).toLowerCase();
}

const isName = (t: SqlToken | undefined) => t !== undefined && (t.kind === 'word' || t.kind === 'name');

const quotedContent = (text: string, t: SqlToken) =>
  text.slice(t.start + t.open.length, t.close ? t.end - t.close.length : t.end);

/**
 * A PostgreSQL `U&"…"` name decoded: `\XXXX`, `\+XXXXXX` and a doubled escape
 * (or the UESCAPE character's). Null when it does not decode — the caller
 * then fails closed.
 */
function decodeUnicodeName(inner: string, escape: string): string | null {
  if (escape.length !== 1 || /[0-9A-Fa-f+'"\s]/.test(escape)) return null;
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== escape) {
      out += ch;
      continue;
    }
    if (inner[i + 1] === escape) {
      out += escape;
      i++;
      continue;
    }
    const long = inner[i + 1] === '+';
    const hex = long ? inner.slice(i + 2, i + 8) : inner.slice(i + 1, i + 5);
    if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== (long ? 6 : 4)) return null;
    const code = parseInt(hex, 16);
    if (code > 0x10ffff) return null;
    out += String.fromCodePoint(code);
    i += long ? 7 : 4;
  }
  return out;
}

/**
 * The name that ends at token `k` — a word, a quoted name, or PostgreSQL's
 * `U&"…" [UESCAPE 'c']` — and the index of its first token. `undecodable`
 * for a `U&` name that does not decode.
 */
function nameEndingAt(text: string, tokens: readonly SqlToken[], k: number): { name: string; start: number; undecodable?: true } | null {
  let nameAt = k;
  let escape: string | null = null;
  const last = tokens[k];
  if (last?.kind === 'string' && tokens[k - 1]?.kind === 'word' && tokens[k - 1]!.upper === 'UESCAPE' && tokens[k - 2]?.kind === 'name') {
    escape = quotedContent(text, last);
    nameAt = k - 2;
  } else if (!isName(last)) {
    return null;
  }
  const token = tokens[nameAt]!;
  const amp = tokens[nameAt - 1];
  const u = tokens[nameAt - 2];
  const unicode =
    token.kind === 'name' && token.open === '"' &&
    amp?.kind === 'punct' && amp.upper === '&' && amp.end === token.start &&
    u?.kind === 'word' && u.upper === 'U' && u.end === amp.start;
  if (!unicode) return escape === null ? { name: nameOf(text, token), start: nameAt } : null;
  const inner = quotedContent(text, token).split('""').join('"');
  const decoded = decodeUnicodeName(inner, escape ?? '\\');
  return decoded === null ? { name: '', start: nameAt - 2, undecodable: true } : { name: decoded.toLowerCase(), start: nameAt - 2 };
}

/** The side-effect call in `text` under one reading's tokens, or null. */
function scan(text: string, tokens: readonly SqlToken[], rules: readonly Rules[]): string | null {
  const files = rules.some((r) => r.fileAsTable);
  /** DuckDB: per paren depth, whether the scan is inside a FROM list. */
  const inFrom: boolean[] = [false];
  /** A string, or a quoted name that reads as a file, where DuckDB expects a table. */
  const fileAt = (k: number) => {
    const next = tokens[k];
    return next?.kind === 'string' || next?.kind === 'dollar' || (next?.kind === 'name' && FILE_NAME.test(nameOf(text, next)));
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.upper === '(') {
      inFrom.push(false);
      // Walk back over `name [. name]*` to the start of the called name.
      let element = nameEndingAt(text, tokens, i - 1);
      if (!element) continue;
      if (element.undecodable) return 'U&"…"';
      const parts = [element.name];
      let j = element.start;
      while (tokens[j - 1]?.kind === 'punct' && tokens[j - 1]!.upper === '.' && (element = nameEndingAt(text, tokens, j - 2))) {
        if (element.undecodable) return 'U&"…"';
        parts.push(element.name);
        j = element.start;
      }
      parts.reverse();
      const before = tokens[j - 1];
      const fn = parts[parts.length - 1]!;
      if (before?.kind === 'word' && NOT_A_CALL_AFTER.has(before.upper.toLowerCase()) && !ALWAYS_A_CALL.has(fn)) continue;
      for (const r of rules) {
        const hit = ruleHit(parts, r);
        if (hit) return hit;
      }
      continue;
    }
    if (!files) continue;
    if (t.kind === 'punct' && t.upper === ')') {
      if (inFrom.length > 1) inFrom.pop();
      continue;
    }
    // DuckDB replacement scans: FROM 'x.csv', JOIN "dir/x.parquet", FROM t, 'x.csv', DESCRIBE 'x.csv'.
    if (t.kind === 'word' && TABLE_VERBS.has(t.upper)) {
      if (t.upper === 'FROM' || t.upper === 'JOIN') inFrom[inFrom.length - 1] = true;
      if (fileAt(i + 1)) return `${t.upper} '…'`;
    } else if (t.kind === 'word' && FROM_LIST_ENDS.has(t.upper)) {
      inFrom[inFrom.length - 1] = false;
    } else if (t.kind === 'punct' && t.upper === ',' && inFrom[inFrom.length - 1] && fileAt(i + 1)) {
      return `, '…'`;
    }
  }
  return null;
}

const remembered = new Map<string, string | null>();

/**
 * The first function `text` calls that acts outside the rows it reads —
 * `pg_terminate_backend`, `OPENROWSET`, `UTL_HTTP.REQUEST`, `url` — under any
 * reading of `dialect`, or null. Without a dialect, every dialect's list.
 */
export function sideEffectCall(text: string, dialect?: string): string | null {
  return rememberRead(remembered, text, dialect, () => {
    const rules = rulesFor(dialect);
    if (rules.length === 0) return null;
    for (const reading of sqlReadingsFor(text, dialect)) {
      const tokens = [...sqlTokens(text, reading)].filter((t) => !isTrivia(t));
      const hit = scan(text, tokens, rules);
      if (hit) return hit;
    }
    return null;
  });
}
