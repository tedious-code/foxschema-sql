# SQL Dialect migration-generation checklist

Per-dialect plan for the `SqlDialect` strategy used by `sql-generator.module.ts`.
Use this when adding a dialect or chasing a "works on dialect X, breaks on Y" bug.
Each dialect lives in `providers/<name>/<name>.sql-dialect.ts`.

## The `SqlDialect` contract

**Required** (every dialect): `identityClause`, `addColumnStatement`,
`modifyColumnStatements`, `dropColumnStatement`, `setDefaultStatements`,
`dropPrimaryKeyStatements`, `parseType`, `renderType`.

**Optional hooks** (omit ⇒ generator uses a generic fallback):

| Hook | Generic fallback | Override when |
|------|------------------|---------------|
| `dropIndexStatement` | `DROP INDEX schema.name;` | engine needs `... ON table` or `IF EXISTS` |
| `dropTriggerStatement` | `DROP TRIGGER schema.name;` | engine needs `... ON table`, `IF EXISTS`, or bare name |
| `createTriggerStatement` | emit stored `definition` verbatim | provider stores only the trigger *body*, not full `CREATE TRIGGER` |
| `dropForeignKeyStatement` | `ALTER TABLE t DROP CONSTRAINT IF EXISTS name;` | engine lacks `DROP CONSTRAINT [IF EXISTS]` |
| `serialSequenceFromDefault` | no pre-created sequence | serial columns reference a backing sequence (Postgres) |
| `dropDependentViewsBlock` / `recreateDependentViewsBlock` | none | ALTER/DROP COLUMN fails while a view depends on the column (Postgres) |
| `scriptSession` | nothing around the script | the engine has a session schema (unqualified names in a view or routine body), or a step needs one transaction (Postgres: the saved views are in an `ON COMMIT DROP` table). Script text only: the executor does both itself |
| `nullableTypeWrapper` | append `NULL`/`NOT NULL` | nullability is encoded in the type (ClickHouse `Nullable(T)`) |
| `inlinePrimaryKeyConstraint` | emit `PRIMARY KEY (cols)` inside CREATE TABLE | engine rejects a table-level PK (ClickHouse: only CHECK/ASSUME there) |
| `createTableSuffix` | none | clauses after the column list — ClickHouse `ENGINE = MergeTree ORDER BY …` |
| `addPrimaryKeyStatements` | `ALTER TABLE t ADD [CONSTRAINT] PRIMARY KEY (cols)` | engine cannot ADD PRIMARY KEY (ClickHouse: `-- review:` recreate) |
| `engineChangeStatements` | none | ENGINE / ORDER BY changed and cannot ALTER in place (ClickHouse) |
| `quoteIdentifier` | ANSI `"name"`, embedded `"` doubled | engine uses another wrapper — MySQL/MariaDB/TiDB backticks, SQL Server/Azure brackets |
| `dropRoleStatement` | `DROP ROLE IF EXISTS role;` | engine has no `IF EXISTS` form — Db2 |
| `roleMemberStatement` | `GRANT role TO member;` / `REVOKE role FROM member;` | engine does not take the standard form — Db2 names the member kind, SQL Server uses `ALTER ROLE … ADD MEMBER` |
| `createTypeStatement` | DB2-style `CREATE TYPE … AS (…) MODE DB2SQL` / `AS base WITH COMPARISONS` | engine has its own type syntax (PostgreSQL ENUM / composite / DOMAIN, SQL Server alias) |
| `dropTypeStatement` | `DROP TYPE [IF EXISTS] name;` | engine drops some kinds with another statement (PostgreSQL `DROP DOMAIN`) |
| `postColumnChangeStatements` | none | table needs maintenance after column changes before its keys/indexes are rebuilt (DB2 `REORG`) |

## Cross-cutting invariants (generator-level, not per dialect)

- **Casing**: `obj.tableName` is the *uppercased match key* from `compare.module.ts`
  (`key()`), **not** a real identifier. Always reference the table via
  `source.name` / `targetTable?.name` (native casing) so CREATE TABLE and the
  following CREATE INDEX / ALTER / trigger statements agree — critical on
  case-sensitive MySQL (Linux, `lower_case_table_names=0`).
- **Identifier quoting**: names come from a live catalog, so they can hold spaces,
  punctuation or non-ASCII letters (`Order Details` ships with Northwind). The
  generator quotes an identifier **only when it cannot be written bare**
  (`isBareIdentifier`), which is why ordinary names are emitted exactly as before.
  `ident()` is idempotent, so pre-quoting a name before handing it to a dialect hook
  is safe — that is how ADD COLUMN and CREATE INDEX are fixed for all 14 at once.
  Matching the delimiters alone is **not** enough to treat a name as already
  quoted: a hostile catalog name that *looks* wrapped (`"a"); DROP TABLE t; --"`)
  is sent through the dialect quoter, not emitted verbatim
  (`isWellFormedQuotedIdentifier`). Line breaks in a name are flattened to
  spaces (`flattenIdentifier`) — they cannot be escaped inside quotes and they
  end a `--` review note, leaving the rest of the name as a statement. Dialect
  hooks that write their own `-- review:` notes should not put a raw catalog
  name into a comment; `keepCommentCommented` is the backstop.
- **Upper-folding engines (Oracle, Db2)**: a name holding a lowercase letter
  exists there only because it was created quoted, so `ident()` quotes it
  (`"orderLines"`, `"Id"`); all-uppercase names stay bare. Applied only when
  the target folds to uppercase and the mapping's `sourceDialect` does too;
  cross-dialect from PostgreSQL/MySQL, `orders` stays bare and lands as
  ORDERS. **A mapping with no `sourceDialect` folds** (the pre-2026-12-19
  behaviour): the names could come from anywhere — the workflow bridge passed
  none and a PostgreSQL→Oracle run created `APP."orders"` — so every caller
  must pass both dialects. `generateObjectDdl(table, dialect)` takes the
  dialect as required (it defaulted to Db2) and treats the object as that
  engine's own. `DROP INDEX` and `DROP FOREIGN KEY/CONSTRAINT` use the
  target's own name, not the uppercased compare key.
- **Sequence START** (2026-12-19): a START-only difference changes the declared
  start, never the live value. The ALTER carries `START WITH n` (PostgreSQL,
  YugabyteDB, CockroachDB, MariaDB — checked live: the next value is unchanged)
  and only when the start actually differs. `alterSequenceRestart` returning
  `''` means "cannot": SQL Server and Db2 have only `RESTART` (moves the live
  value), Oracle has neither (ORA-02283), so those get a `-- review:` note.
  `RESTART WITH` used to be emitted whenever a start was known, so even an
  INCREMENT change reset the sequence. (The hook keeps its old name,
  `alterSequenceRestart`; its docstring describes the START WITH meaning.)
- **ALTER SEQUENCE is diff-minimal** (2026-12-20): each clause (`AS`, `START
  WITH`, `INCREMENT BY`, `MINVALUE`, `MAXVALUE`, `CYCLE`, `CACHE`) is emitted only
  when it differs from the target's sequence, and a sequence with nothing to
  change gets no ALTER at all (it used to restate every known attribute, and
  `NO CYCLE` always). It matters most on MariaDB, where any ALTER SEQUENCE drops
  the cached block (see the MariaDB note). An unknown start on either side
  (Oracle) is not a difference — in compare too, and so is an unknown data type
  (Oracle sequences have none), so an Oracle↔PostgreSQL pair with equal
  settings compares UNCHANGED; known data types compare case-insensitively. With no target sequence known
  every attribute is still stated.
- **Foreign-key names in a diff**: `ForeignKeyDiff.name` is the uppercased
  compare key too. An ADD on an existing table takes the name from the source
  table's own FK (`nativeFkName(…, 'source')`); emitting the key turned
  `fk_ol_orders` into FK_OL_ORDERS on SQL Server and Db2 (2026-12-20).
- **Column names in a diff**: `ColumnDiff.name` is the uppercased match key, exactly
  like `tableName`. Use `source?.name ?? target?.name` for DDL, or you rename the
  user's `new col` to `NEW COL`.
- **FK capability**: `dialectSupportsFk(name)` is authoritative. When `alterAdd` is
  false (SQLite, ClickHouse) the generator inlines the constraint in CREATE TABLE if
  `createInline`, and otherwise emits `-- review:` — never `ALTER TABLE ... ADD
  CONSTRAINT`, which those engines reject outright.
- **Index / trigger / FK names** emitted into a statement must be **bare**
  (`bareName`) — they live in the qualified table's schema; a schema-qualified
  index name is a syntax error in PG/MySQL/SQL Server.
- **FK dependency order**: ADDED tables are topologically sorted
  (`sortAddedByDependency`) so a referenced table is created before its referencer
  (e.g. `orders` before `order_items`). Cycles broken arbitrarily.
- **Drop order in ALTER**: drop FK constraints → drop indexes → column changes →
  re-add PK → re-add indexes → re-add FKs → triggers. Don't reorder casually.
- **Drop order across phases** (`inboundDependentDrops`): the DROP phase runs
  before the ALTER phase, which is where a *surviving* table loses its FK,
  trigger or column. So a removed table's DROP step first drops the REMOVED /
  MODIFIED FKs of surviving tables that point at it, and a removed routine's
  DROP step first drops surviving tables' REMOVED / MODIFIED triggers whose
  definition names it; the ALTER phase then skips those (`preDropped`) — Oracle
  and SQL Server have no `DROP CONSTRAINT IF EXISTS`. Removed TYPEs and
  SEQUENCEs are planned after the ALTER phase (a surviving column can still use
  the type, or default to the sequence, until its ALTER), and the script shows
  them in a closing `DROP REMOVED TYPES AND SEQUENCES` section. Removed
  procedural objects drop triggers → views (a view that reads another first) →
  routines. Without this, Oracle failed with ORA-02449 after ten committed
  DROPs (2026-12-07), and PostgreSQL dropped a table before the FK, a function
  before its trigger and a type before its column.
- **Defaults**: provider must hand back a *renderable* default (quoted for string
  types). Cross-dialect only a literal travels — number, string (a PostgreSQL
  `::type` cast is taken off), NULL — on CREATE TABLE, ADD COLUMN and MODIFY;
  any other default (`nextval(…)`, `getdate()`) is a `-- review:` note. It used
  to be emitted verbatim on CREATE / ADD COLUMN, and PostgreSQL→ClickHouse
  failed for every serial table.
- **Phantom diffs after the 2026-12-19 provider fixes** (one-time): Lokee
  history and snapshots taken before it hold SQLite expression defaults without
  parentheses (`datetime('now')`, now `(datetime('now'))`), SQLite UNIQUE
  autoindexes without `constraint`, and Oracle CHAR-semantics / national string
  types as byte lengths (`VARCHAR2(200)`, now `VARCHAR2(50 CHAR)`; `NVARCHAR2(40)`,
  now `NVARCHAR2(20)`) and identities as ALWAYS. Comparing such a version with a
  live read shows those columns as changed once; a fresh snapshot clears it.
- **Cross-dialect procedural objects** (VIEW/FUNCTION/PROCEDURE/TRIGGER) are emitted
  as a `MANUAL REVIEW REQUIRED` comment block, never auto-translated.
- **Catalog definitions are emitted whole**, comments included. A routine or
  trigger definition can open with `--` lines (SQL Server keeps everything before
  CREATE in the batch), so it is pushed through `definitionStatement`, which
  exempts it from the `keepCommentCommented` backstop — that backstop once
  commented out every line of such a definition and the step "succeeded" without
  creating anything.
- **Schema remap** (`remapSchema`): `src.` → `tgt.` in bare, `"…"`, `` `…` `` and
  `[…]` form. On MySQL/MariaDB/TiDB only the text outside string literals is
  rewritten (`'…'` and `"…"` are data there); elsewhere literals are rewritten too,
  because PostgreSQL writes a sequence reference as `'demo_a.seq'::regclass`.

### Between engines

- **Collation names stay in their engine** (`portableCollation`). Another family
  gets none; MySQL and MariaDB keep a name unless only one of them has it
  (`_0900_`, `uca1400`), and such a name is no difference either.
- **Roles are compared only within one engine.** They belong to the whole
  database, and only the Db2 provider lists them with a schema.
- **SQL Server renders text as NCHAR / NVARCHAR.** Types reach its render map
  only from another engine, whose text is Unicode; VARCHAR stored `?` for what
  its code page lacks. NVARCHAR holds 4000 characters, then `(max)`.
- **CockroachDB renders `integer` as `int4`** (its `integer` is 64-bit).
- **PostgreSQL and its relatives get at most 6 digits of a second**, with a
  note: PostgreSQL cuts a longer request itself, CockroachDB refuses it.
- **A type equals what it is migrated to** (`sameTypeBetween`), in either
  direction: `boolean` and SQLite `INTEGER`, `integer` and Oracle `NUMBER(10,0)`.
  A column that changes in another way keeps such a type as it is.
- **SQLite ignores a text length** (`ignoresTextLength`), so as a target its
  length is no difference.
- **Foreign keys match by columns and parent, not by name.** SQLite does not
  report the names. The index MySQL and MariaDB make for a key is part of it.

## Connections, pools and transactions (adapters in `@foxschema/db`)

`acquire(…, pooled)`: `pooled: false` is a connection of the caller's own
(a migration, an SQL editor session), closed on release; `pooled: true` is
borrowed and handed back. **No pool in use resets a connection on release**, so
a borrowed connection must never go back inside a transaction (P0-9,
2026-12-07). What each adapter does, and what the driver gives it to go on:

- **PostgreSQL / Redshift / CockroachDB / YugabyteDB** (`pg`): `pg.Pool` does
  not reset a released client — one released inside `BEGIN` (or in a failed
  transaction) stays there for the next borrower. The client knows its state
  from ReadyForQuery (`getTransactionStatus()`: `I`/`T`/`E`); `release`
  destroys a client in `T` or `E`. `pooled: false` is a `pg.Client`.
- **MySQL / MariaDB / TiDB** (`mysql2`): the pool does not reset either, and
  mysql2 keeps no transaction flag. Every OK packet carries the server status
  (`SERVER_STATUS_IN_TRANS` 1, `SERVER_STATUS_AUTOCOMMIT` 2); the adapter keeps
  the last one on the connection. A SELECT carries none — under
  `autocommit = 0` it opens a transaction the client never hears about, so
  autocommit off counts as dirty and reports `unknown`. `release` destroys a
  pooled connection that is in a transaction, has autocommit off, or ran
  `LOCK TABLES` / `LOCK INSTANCE` / `FLUSH … WITH READ LOCK` / `XA START`
  (locks that outlive the statement; read from the text). `pooled: false` is
  `createConnection`, ended on release; it gets an `'error'` listener
  (`guardClientErrors`) — an editor session holds it idle for minutes, and a
  KILL or `wait_timeout` emits `'error'` with no command to fail, which
  unheard killed the API process.
- **SQL Server / Azure SQL** (`mssql`): there is no connection object to hold —
  each `Request` runs on whichever pooled connection is free. A session
  therefore gets a **pool of exactly one** connection (`pooled: false`),
  closed on release. **mssql 12.x `connect()` opens a test connection and
  destroys it** before the pool exists, and the session's own connection is
  only opened by the first request — so `beforeConnect` fires twice on a
  healthy pool and counting connects is wrong. `acquire` runs
  `SELECT @@SPID` to establish the session; a connect after that, or the
  session's tedious connection found `closed`/`hasError` before a statement,
  means the driver replaced a dropped session, and the handle refuses to run
  on (checked before the request, or the pool would quietly open a fresh
  session and run there). **`Request.query()` always goes through
  `sp_executesql`**, parameters or not: `BEGIN TRAN` alone fails with
  "Transaction count after EXECUTE indicates a mismatching number of BEGIN and
  COMMIT statements", and a `SET`, `USE` or `#temp` table ends with the call.
  On a dedicated handle a statement without parameters goes as a batch
  (`request.batch()`, tedious `execSqlBatch`); batch returns no `columns`, the
  recordset carries them. The shared pool keeps `sp_executesql` so one
  borrower's `SET` never reaches the next. On the **shared** pool,
  `release` is wrapped: a connection that comes back with tedious'
  `inTransaction` set (from the server's begin/commit/rollback ENVCHANGE
  tokens — sees `BEGIN TRAN` as SQL and `IMPLICIT_TRANSACTIONS`) is closed, so
  SQL Server rolls it back and validate-on-acquire replaces it. An adapter
  transaction still open on release is rolled back (mssql's `Transaction`
  keeps its connection checked out until it ends).
- **Oracle** (`oracledb`): there is no `BEGIN`. A transaction starts with the
  first DML (or `SET TRANSACTION`), and node-oracledb defaults `autoCommit` to
  false, so the adapter autocommits every statement outside
  `beginTransaction … commit/rollback`. `connection.close()` rolls back
  uncommitted work, for a pooled connection as for a standalone one, so
  release needs no rollback of its own — it must only never commit. A
  dedicated `getConnection` takes the same `connectTimeout` as the pool.
  Because each statement commits on its own, a `ROLLBACK` after an `UPDATE`
  undoes nothing; the editor says so (a notice) and points at
  `SET TRANSACTION …`, which opens a transaction the adapter keeps. A
  `SET TRANSACTION` that fails must put the adapter back to autocommit.
- **Db2** (`ibm_db`): Db2 SQL has no `BEGIN` and ODBC autocommits; only the
  adapter's `beginTransaction` (autocommit off) opens one, and ibm_db flags it
  in `db.conn.inTransaction`. ibm_db's pooled `close()` fires a rollback
  without waiting and pools the connection at once; a raw `close()` is
  `SQLDisconnect`, which Db2 CLI refuses (SQLSTATE 25000) while a
  manual-commit transaction is open. `release` rolls back, and waits, first.
- **SQLite** (`better-sqlite3`) and **DuckDB**: one cached handle per file is
  shared by every caller, so a `BEGIN` on it takes everyone in. A dedicated
  caller gets a handle (DuckDB: a connection on the shared instance) of its
  own, closed on release. better-sqlite3 reads the engine's state
  (`db.inTransaction`).
- **SQLite creates a view over a column that does not exist** and only fails
  when it is read — `PRAGMA table_info(view)` throws "no such column". The
  provider loads such a view with no columns instead of failing the schema.
- **ClickHouse, Redis, MongoDB**: no transactions through Fox (ClickHouse is
  stateless HTTP; Redis and MongoDB statements come from `parseSqlSubset`,
  and MongoDB transactions need a replica set) — begin/commit/rollback are
  no-ops and there is nothing to reset.
- `transactionState(connection)` (optional, read by
  `ConnectionFactory.transactionState`): pg, SQLite, MySQL family (from OK
  packets), SQL Server (dedicated handles only) and Db2 answer; the others
  return `unknown` and the caller falls back to the statement text.

### Reads that are not reads, and read-only sessions (security audit 2026-12)

A SELECT can kill sessions, read server files, run programs or reach other
servers through a function call. The classifier (`sql-text/side-effects.ts`)
prices these as `ddl` on top of their verb, per dialect, by the called name
(schema/package-qualified or quoted too): PostgreSQL family
`pg_terminate_backend` / `pg_cancel_backend` / `pg_reload_conf` /
`pg_read_file` / `pg_ls_*` / `lo_import` / `lo_export` / `dblink*` /
`set_config` / `nextval` / `setval` / `crdb_internal.*` / `cron.*`, and the
built-ins that **run SQL from a string** (`query_to_xml*`, `ts_stat`,
`ts_rewrite`, tablefunc `crosstab*` / `connectby`, `pg_background_*`;
`table_to_xml` / `cursor_to_xml` take a table or an open cursor, not SQL).
**PostgreSQL `U&"\0070g_read_file"` (and `UESCAPE '!'`) is
`pg_read_file`**: the scan decodes `U&` names and fails closed on one that does
not decode;
SQL Server `OPENQUERY` / `OPENROWSET` / `OPENDATASOURCE` (a call even after
INTO: `INSERT INTO OPENQUERY(lnk, '…')` writes on the linked server) / `xp_*` /
`sp_OA*` / `dm_os_enumerate_filesystem`;
Oracle and Db2 `UTL_*` / `DBMS_*` packages except the read-only ones
(`DBMS_METADATA`, `DBMS_XPLAN`, `DBMS_LOB` …), `HTTPURITYPE` (and
`HTTPURITYPE.CREATEURI`), Db2
`ADMIN_CMD` and `SYSPROC.*` except the monitoring table functions; MySQL
`LOAD_FILE` and the `sys_exec` UDFs; ClickHouse table functions `url` /
`file` / `executable` / `s3` / `remote` / `mysql` / …; SQLite
`load_extension` / `readfile` / `writefile`; DuckDB `read_*` / `glob` /
`getenv` / `query()` / `query_table()` (SQL from a string) and replacement
scans — a string or a file-like quoted name (`"x.csv"`, not `"my.table"`) after
FROM / JOIN, after a comma in a FROM list, or after DESCRIBE / SUMMARIZE (it
runs inside the Fox server). So do
`COPY … PROGRAM` and `COPY … FROM / TO '<file>'` (only `STDIN` / `STDOUT` stay
plain `dml`), `LOAD …` and Redshift `UNLOAD`. `implicitCommitReason` reads the
categories **by syntax** (`categoriesBySyntax`): `SELECT LOAD_FILE(…)` needs
schema power but commits nothing.

A caller whose role may only read runs in a read-only session
(`readOnlySessionSql`, packages/server sql-editor
`read-only-session.service.ts`; editor runs and code cells), so a write inside
a function body is refused by the database:

- **PostgreSQL / CockroachDB / YugabyteDB**: `SET default_transaction_read_only
  = on`, said again before every statement, `RESET` after the run. Not one
  `BEGIN READ ONLY` around the run: a failed statement would abort the rest
  and the page-wrap syntax probe. Said again because **`set_config(
  'default_transaction_read_only', 'off', false)` works inside a READ ONLY
  transaction** (verified live) and turns the next statement read-write.
  **`pg_terminate_backend`, `pg_cancel_backend`, `set_config`, `dblink` still
  run in a READ ONLY transaction** — the classifier is what stops them.
- **MySQL / MariaDB**: `SET SESSION TRANSACTION READ ONLY`, then
  `SET SESSION transaction_read_only = DEFAULT` (`tx_read_only` on MySQL <
  5.7.20 and MariaDB < 11.1; both tried). Not `… READ WRITE`: that overrides a
  server whose global `transaction_read_only` is ON. Writes fail with "Cannot
  execute statement in a READ ONLY transaction"; temporary tables are still
  allowed. `LOAD_FILE` and `INTO OUTFILE` are not
  table writes and still run.
- **Oracle**: one `SET TRANSACTION READ ONLY` transaction for the run, opened
  through the adapter first (autocommit would end it at once), rolled back.
  **A `PRAGMA AUTONOMOUS_TRANSACTION` function still writes and commits under
  `SET TRANSACTION READ ONLY`.**
- A pooled connection whose reset fails is **discarded** (pg `release(true)`,
  mysql2 `destroy()`, Oracle `close({ drop: true })`), never pooled.
- **PgBouncer in transaction pooling mode defeats the session setting**: the
  `SET` and the statements after it may land on different server connections.
- Side effects inside a **user-defined function** are caught by neither layer
  beyond what the read-only session refuses (table writes).
- **None**: SQL Server / Azure SQL / Db2 (no read-only transaction mode); TiDB
  (`START TRANSACTION READ ONLY` is a no-op function, refused unless
  `tidb_enable_noop_functions` is on); Redshift (not verified); SQLite (a
  `PRAGMA query_only` toggle on the shared handle races between requests);
  DuckDB (`enable_external_access` cannot be turned back on for the shared
  instance); ClickHouse (`readonly` is a per-query setting the adapter does
  not pass); Redis, MongoDB.

### Dates, row counts and editor text (P1 round 2026-12)

- **Zoneless temporals come back as text.** DATE is `YYYY-MM-DD`; DATETIME /
  TIMESTAMP without zone are `YYYY-MM-DD HH:MM:SS[.f…]`, never shifted by the
  app server's time zone. Zoned types (`timestamptz`, `datetimeoffset`, Oracle
  `TIMESTAMP WITH TIME ZONE`) stay Dates. pg family and Redshift: per-client
  `types` for 1082/1114. mysql2: `dateStrings: true`. SQL Server: mssql reads
  them in UTC; the adapter turns them into text from column metadata, with
  `nanosecondsDelta` for `datetime2`/`time`. Db2 already returns text.
- **Oracle thin mode (oracledb 26):** `fetchAsString` ignores NLS and returns
  `Date.toString()`, and the decoder floors TIMESTAMP fractions to
  milliseconds (a WHERE on a microsecond value misses). The adapter reads DATE
  / TIMESTAMP as wall-clock text with a per-execute `fetchTypeHandler`.
  **Never set a session-wide `NLS_DATE_FORMAT`**: it breaks users'
  `'01-JAN-24'` literals and `TO_CHAR(d)`. Fox's own writes (grid Save, Data
  Peek, data migrate) wrap values in `TO_DATE(…,'YYYY-MM-DD HH24:MI:SS')` /
  `TO_TIMESTAMP(…,'YYYY-MM-DD HH24:MI:SS.FF')` (rowDml `boundValue`).
- **Data compare** compares temporal strings by value (`resultCellsEqual`): a
  bare date equals midnight, ISO `T…Z` equals the space form, and fractions
  compare at the shorter precision (Oracle ms vs PostgreSQL µs).
- **Affected rows** are recorded per connection (`affected-rows.ts`,
  `ConnectionFactory.affectedRows`): pg `rowCount`, mysql2 `affectedRows`,
  oracledb `rowsAffected`, better-sqlite3 `changes`. mssql `rowsAffected` lists
  trigger counts before the statement's own and counts `DECLARE x = …` as 1,
  so the adapter takes the last count and only for INSERT/UPDATE/DELETE/MERGE.
  Db2 (ibm_db `query()` gives none), DuckDB (returns a `Count` row),
  ClickHouse, Redis, MongoDB report no count.
- **Sequences after explicit ids:** an explicit-id INSERT leaves PostgreSQL /
  CockroachDB / YugabyteDB sequences behind (SERIAL is a `nextval()` default,
  not an identity column). Data migrate resyncs them after commit
  (`sequence-resync.ts`), never below the sequence's last value or start.
  SQL Server and TiDB move their counters themselves; Oracle and Db2 need DDL,
  so the user gets a warning.
- **Utilities probes:** TiDB `STATEMENTS_SUMMARY` has no `SUM_*` row columns
  (use `AVG_* × EXEC_COUNT`). Db2 lock waits come from
  `SYSIBMADM.MON_LOCKWAITS`; `MON_GET_APPL_LOCKWAIT` has no user ids, wait
  time or statement text.
- **MySQL-family executable comments:** MySQL runs `/*!…*/`, MariaDB `/*!` and
  `/*M!`, TiDB `/*!` and `/*T!`; every other engine reads them as comments.
  `splitSqlStatements(sql, dialects)` keeps one as statement text only when
  every destination runs that prefix (a comment-only statement is an error on
  Oracle and others); the editor passes the tab's destination dialects. The
  gate and Safe mode classify the comment's content under each MySQL-family
  reading regardless. MariaDB `SET STATEMENT … FOR <stmt>` is priced by
  `<stmt>`.

## Per-dialect notes

### MySQL / MariaDB (`mysql.sql-dialect.ts`, shared)
- **Server defaults** (Server Config): MySQL reads them from
  `performance_schema.variables_info` (`VARIABLE_SOURCE = 'COMPILED'`), MariaDB
  from `information_schema.SYSTEM_VARIABLES` (`DEFAULT_VALUE`,
  `GLOBAL_VALUE_ORIGIN`), TiDB from `information_schema.variables_info`
  `DEFAULT_VALUE` (`''` means unknown).
- **TiDB status:** `information_schema.global_status` is empty — pool counts
  come from `PROCESSLIST`, uptime only from `SHOW STATUS`.
- Case-sensitive table names on Linux — see casing invariant above.
- `VIEW_DEFINITION` is fully qualified with the database the view was created in,
  in backticks (`` `demo_a`.`customers` ``). The generator's remap has to catch the
  backticked form or the target's views keep reading the source database.
- PK constraint is always named `PRIMARY`; `renderCreateTable` skips the
  `CONSTRAINT <name>` clause for that reserved name.
- `modifyColumnStatements` = `MODIFY COLUMN` and **must re-state** `NOT NULL` +
  `AUTO_INCREMENT` + `DEFAULT` (MODIFY replaces the whole column definition — a
  type change lost the default on MySQL, MariaDB and TiDB until 2026-12-19).
- **FK-backing index (error 1553)**: an FK needs an index starting with its
  columns on the child table, and with its referenced columns on the parent
  (the PK counts). `DROP INDEX` on the only such index fails ("needed in a
  foreign key constraint") after everything before it committed. The FK is
  **never** dropped and re-added to get round it: the catalog read carries no
  ON DELETE / ON UPDATE rule and the re-add lost the parent's schema.
  `mysqlIndexPlan` instead: a MODIFIED index is one
  `ALTER TABLE t DROP INDEX x, ADD [UNIQUE] INDEX x (…)` on MySQL/MariaDB
  (checked against the finished index set). **TiDB checks each part of a
  multi-change ALTER**, so the one-statement form still fails there; it gets a
  temporary copy of the old index (`x_fox_tmp`) that carries the FK across. A
  REMOVED index whose job an ADDED index takes over is dropped after the
  creates. One whose loss would leave an FK (child or parent side, read from
  the whole compare) uncovered is kept, with a `-- review:` note. All checked
  live on MySQL 8, MariaDB and TiDB, ON DELETE CASCADE intact.
- **MariaDB sequences**: any `ALTER SEQUENCE` discards the cached block, so the
  next value jumps to the end of it (1001 with the default cache of 1000). That
  is not a reset — the value never goes back — but a `NOCACHE` sequence is the
  only one whose next value stays exactly where it was. Accepted, not worked
  around: the generator only keeps the ALTER from being emitted when nothing
  changed (ALTER SEQUENCE is diff-minimal); a real change still jumps.
- `dropIndexStatement` ⇒ `DROP INDEX name ON table`.
- `dropTriggerStatement` ⇒ `DROP TRIGGER IF EXISTS name` (no `ON table`).
- `createTriggerStatement` ⇒ wrap body-only `ACTION_STATEMENT`.
- `dropForeignKeyStatement` ⇒ `ALTER TABLE t DROP FOREIGN KEY name`
  (no `DROP CONSTRAINT IF EXISTS` in MySQL).
- ⚠️ **CREATE FUNCTION + binary logging (error 1419)**: with binlog on and no
  `SUPER`/`SYSTEM_VARIABLES_ADMIN`, MySQL refuses CREATE FUNCTION unless the routine
  is declared `DETERMINISTIC`/`NO SQL`/`READS SQL DATA`. We do **not** wrap routines
  with `SET GLOBAL log_bin_trust_function_creators` — that statement *also* needs the
  privilege the user lacks, so it can't help (and would itself fail mid-migration).
  Routine bodies are emitted verbatim; the prerequisite is environmental: a privileged
  user/DBA sets `log_bin_trust_function_creators=1` (session or my.cnf) once before the
  deploy, or the source routines carry a characteristic clause. (Decision: user/DBA
  owns the server flag; tool stays out of it.)
- Provider gotchas: `ROUTINE_DEFINITION` is NULL for a user who neither created the
  routine nor holds `SHOW_ROUTINE` (MySQL 8.0.20+) / `SHOW CREATE ROUTINE` (MariaDB
  11.3+; `SELECT` on `mysql.proc` also works), and `SHOW CREATE FUNCTION/PROCEDURE`
  answers NULL too. A view without `SHOW VIEW` has the text `''`. Compare names such
  objects in its `warnings` (`schema-diff/unread-definitions.ts`). Without `TRIGGER`
  the triggers are not listed at all, which nothing detects. `COLUMN_DEFAULT` stores string
  defaults unquoted → `normalizeDefault()`.

### PostgreSQL (`postgres.sql-dialect.ts`)
- `serialSequenceFromDefault` — create backing sequence before the table/column;
  `OWNED BY` ties its lifecycle.
- `dropDependentViewsBlock` / `recreateDependentViewsBlock` — guard ALTER/DROP
  COLUMN against view dependencies.
- `dropIndexStatement` / `dropTriggerStatement` use `IF EXISTS` (+ `ON table` for
  triggers). `DROP CONSTRAINT IF EXISTS` fallback is correct — no FK override needed.
- Provider: `timestamp without/with time zone`, `character varying`, `bytea` mapping.
- Types: ENUM (`E`), composite (`O`, standalone `CREATE TYPE … AS (…)` only — a
  table's own row type is not one) and DOMAIN (`D`). A domain is `CREATE DOMAIN`
  with its `DEFAULT`, `NOT NULL` and named `CHECK`s (`userType.domain`), and is
  dropped with `DROP DOMAIN` — PostgreSQL refuses `CREATE TYPE x AS base` and
  `DROP TYPE` on a domain.

### SQL Server / Azure SQL (`sqlserver.sql-dialect.ts`; azure re-exports it)
- **`sp_rename` and `ALTER COLUMN` are refused for a column a filtered index names** in its `WHERE` ("one or more objects access this column"), indexed or not. Fox's SQL Server index model has no filters; Rename Column scripts such indexes from `sys.indexes` when it runs.
- `modifyColumnStatements` = `ALTER COLUMN`, must re-state nullability + `IDENTITY(1,1)`.
  **A bound default constraint blocks a type change (error 5074)**, so the
  statement lifts it off first and restores the same constraint — name and
  `sys.default_constraints.definition` held in variables — after the ALTER,
  all in one batch. When the generator sets a new default right after
  (`modifyColumnStatements`' `defaultWillBeSet`), the old one is not put back:
  `DEFAULT 'N/A'` cannot bind to the column once it is an int. The column
  lookup uses the bare name (`sys.columns` has no brackets).
- **Every T-SQL variable name is unique per statement** (`tsqlVariable`, a hash
  of table, column and role: `@df_1x3k9`). The executor runs statements as
  separate batches, but the downloadable script has no GO, so SSMS runs it as
  one batch and a second `DECLARE @df` was Msg 134.
- `dropIndexStatement` ⇒ `DROP INDEX name ON table`.
- `dropTriggerStatement` ⇒ `DROP TRIGGER IF EXISTS schema.name`.
- Default fallback `DROP CONSTRAINT IF EXISTS` is valid on SQL Server 2016+.
- Provider: `normalizeSSDefault()` strips wrapping parens (`('active')`, `((0))`).
- **No session schema** (SQL Server and Azure SQL): `setCurrentSchema` is a
  no-op. Fox-generated table SELECTs (compare, Peek) qualify the table with the
  connection schema (`qualifiedTableParts`); freeform editor SQL gets a
  non-blocking hint to qualify names, never a rewrite. ClickHouse's
  `setCurrentSchema` is a no-op too — its schema is the connection's database.
- **`OBJECT_ID()` of an unknown name is NULL**, and
  `sys.dm_db_index_physical_stats` reads a NULL object_id as *every* object —
  an index-fragmentation probe for a missing table returned all indexes. Pin
  the object_id (refuse when it is NULL).

### Oracle (`oracle.sql-dialect.ts`)
- `modifyColumnStatements` = `MODIFY`, restate nullability.
- Provider: `DATA_LENGTH` is bytes. CHAR-semantics strings are read from
  `CHAR_LENGTH`/`CHAR_USED` and written `VARCHAR2(50 CHAR)` (a bare length
  follows the target session's NLS_LENGTH_SEMANTICS); `NVARCHAR2`/`NCHAR` use
  `CHAR_LENGTH` (DATA_LENGTH doubled them). `parseType` strips the `CHAR`/`BYTE`
  qualifier so cross-dialect keeps the length. Identity generation comes from
  `ALL_TAB_IDENTITY_COLS.GENERATION_TYPE` (+ `DEFAULT_ON_NULL` ⇒
  `BY DEFAULT ON NULL`); it was hard-coded ALWAYS.
- Sequences: `ALL_SEQUENCES` has no start column (only `LAST_NUMBER`, the
  cached high-water mark, which moves with use). The provider reports **no
  start** — it used to copy `MIN_VALUE`, which is wrong for a descending
  sequence (it starts at `MAX_VALUE`) and showed a false START diff against
  every other engine. Compare ignores a start unknown on either side. CREATE
  SEQUENCE keeps a START WITH the source reported (a PostgreSQL START WITH 100000
  must not restart at 1 and collide with migrated ids); an Oracle source has
  none, so Oracle applies its own default (MINVALUE ascending, MAXVALUE
  descending). `wrapCreateSequence` (and `wrapAlterSequence`) drop a source's
  `AS <type>` (Oracle has none) and write `CACHE 1` as `NOCACHE`
  (ORA-04010: CACHE must be at least 2; PostgreSQL's default is 1).
- **CREATE … IF NOT EXISTS is 23ai only** (19c / 21c: ORA-00922). The sequence
  hook gets no server version, so CREATE SEQUENCE is wrapped like `oracleDrop`'s
  pre-23 path: `BEGIN EXECUTE IMMEDIATE '…'; EXCEPTION WHEN OTHERS THEN IF
  SQLCODE != -955 THEN RAISE; END IF; END;` (an existing sequence is kept).
- `dropIndexStatement` / `dropTriggerStatement` schema-prefixed, **no** `IF EXISTS`,
  **no** `ON table`.
- `createTriggerStatement` — reconstruct from body-only `TRIGGER_BODY`, parsing
  `TRIGGER_TYPE` (BEFORE/AFTER/INSTEAD OF, EACH ROW) + `TRIGGERING_EVENT`.
- `dropForeignKeyStatement` ⇒ plain `ALTER TABLE t DROP CONSTRAINT name` (Oracle has
  no `IF EXISTS`; a missing FK is a real error to surface).
- `dropTableStatement` ⇒ `DROP TABLE … CASCADE CONSTRAINTS`. Without it a table
  another table references fails with ORA-02449 — and since Oracle DDL
  autocommits, every drop before it in the plan is already permanent. It drops
  only the referencing FK constraints (views over the table go invalid, they
  are not dropped). The generator drops the FKs of tables it keeps first; this
  covers tables outside the plan, e.g. a selective revert (SQL Server does the
  same with `preDropTableStatements`).

### DB2 (`db2.sql-dialect.ts`) — primary target
- **Index statistics before RUNSTATS:** `SYSCAT.INDEXES.NLEAF` and
  `NUM_EMPTY_LEAFS` are `-1` until RUNSTATS has run — treat the index as not
  analysed, never as 100% (or 0%) fragmented.
- **Reorg-pending**: `DROP COLUMN` (and some type changes) leave the table in a state
  where `SELECT` still works but every INSERT/UPDATE/DELETE — and every index/key
  rebuild — fails with **SQL0668N reason code 7** until `REORG` runs. Because reads
  keep working, a migration without it looks successful and hands back a table nobody
  can write to. `postColumnChangeStatements` emits
  `CALL SYSPROC.ADMIN_CMD('REORG TABLE …')` before the keys/indexes are rebuilt.
  Bare `REORG TABLE` is a CLP command, not SQL, and cannot be sent over a connection.
- **ADMIN_CMD commits**: `CALL SYSPROC.ADMIN_CMD(…)` commits the open unit of work,
  so once that REORG has run, ROLLBACK cannot undo the steps before it. The
  migration executor asks `statementCommitsImplicitly` (`@foxschema/sql`,
  `modules/sql-text/implicit-commit.ts`, re-exported by `@foxschema/db`) and
  reports those steps as committed instead of "rolled back — target unchanged";
  the server refuses ADMIN_CMD in a multi-statement One transaction run, and the
  editor, reading the same rule, runs such a batch statement by statement.
- **Index reorg (Utils / Edit table):** Db2 cannot reorganise a single index
  (`REORG INDEX name` → SQL0270N reason 89). Defrag emits
  `CALL SYSPROC.ADMIN_CMD('REORG INDEXES ALL FOR TABLE …')` then `RUNSTATS`
  (`packages/features/src/providers/db2/db2.index-fragmentation.ts`). Quote names as `SYSCAT` stores
  them: fold the **schema** to uppercase (it is what the user typed in the
  connection, and schema browse looks it up with `toUpperCase()`), but quote the
  **table exactly as given** — every caller passes the name schema browse read
  from `SYSCAT.TABLES`. Do not fold the table, single-case or not: a table
  created as `"orders"` would be aimed at `ORDERS` — SQL2211N if there is none,
  someone else's table if there is (`db2ReorgTarget`). Quoting the typed schema
  case (`"demo_a"."ORDERS"`) is SQL2211N for a table the probe just listed.
- `modifyColumnStatements` — `SET DATA TYPE` can't carry nullability; emit a
  **separate** `SET NOT NULL` / `DROP NOT NULL`.
- `dropIndexStatement` / `dropTriggerStatement` schema-prefixed, no `ON table`.
- Triggers stored as full `CREATE TRIGGER` ⇒ no `createTriggerStatement` needed.
- `dropForeignKeyStatement` ⇒ `ALTER TABLE t DROP FOREIGN KEY name` (no `IF EXISTS`).

### SQLite (`sqlite.sql-dialect.ts`)
- `RENAME COLUMN` (3.25+) rewrites the indexes, views and triggers that name the column itself (Rename Column relies on this, checked live).
- No `ALTER COLUMN` for type/nullability, no `ALTER` default, no `DROP PRIMARY KEY`
  ⇒ those hooks emit `-- review:` comments (table must be recreated), never invalid SQL.
- `dropIndexStatement` / `dropTriggerStatement` ⇒ `IF EXISTS`, bare name (global namespace).
- `dropForeignKeyStatement` ⇒ `-- review:` note (SQLite can't drop a constraint in
  place; the table must be recreated), never invalid SQL.
- **UNIQUE constraints are `sqlite_autoindex_<table>_<n>` indexes** (`PRAGMA
  index_list` origin `u`). The provider flags them `constraint: true` and lists
  them in declaration order (index_list is newest-first; `<n>` follows the
  CREATE TABLE order); the generator declares them as `UNIQUE (cols)` in CREATE
  TABLE (`constraintsOnlyInCreateTable`, the FK matrix's "inline only") and
  never as CREATE INDEX — the name is reserved for internal use. Adding or
  dropping one on an existing table is a `-- review:` note. Only names starting
  `sqlite_autoindex_` get this: another engine's named UNIQUE constraint
  (`constraint: true` from SQL Server) stays a `CREATE UNIQUE INDEX` under its
  own name.
- Provider: `dflt_value` drops the parentheses of an expression default
  (`DEFAULT (datetime('now'))` reads `datetime('now')`, which is a syntax error
  after DEFAULT); anything not a literal or `CURRENT_*` is wrapped again.

### Redshift (`redshift.sql-dialect.ts`)
- Postgres subset. `modifyColumnStatements` ⇒ `-- review:` (no in-place ALTER type).
- `IDENTITY(seed,step)` on the column. `dropIndex/Trigger` Postgres-style with `IF EXISTS`.

### ClickHouse (`clickhouse.sql-dialect.ts`)
- A sorting-key column cannot be renamed or retyped. `MODIFY COLUMN` keeps the default and comment; a nullable column must stay `Nullable(T)` — `LowCardinality(Nullable(T))` for dictionary encoding — or its NULLs fail to convert.
- `nullableTypeWrapper` ⇒ `Nullable(T)`; generator skips `NULL`/`NOT NULL` keywords
  but still emits `DEFAULT` after the wrapped type (CREATE TABLE, ADD COLUMN) —
  it skipped the default too until 2026-12-19, so every default was lost.
  A type-only `MODIFY COLUMN` keeps the existing default (checked live).
- The provider unwraps `Nullable(T)` into `type: T, nullable: true`, so
  `modifyColumnStatements` re-wraps the type itself (MODIFY replaces the type).
  **`Nullable(T)` → `T` is a `-- review:` note, never DDL**: the mutation fails on
  the first NULL and stays queued, leaving the table unreadable until it is killed,
  and `MODIFY … DEFAULT x` does not fill existing NULLs. The note gives the
  `ALTER TABLE … UPDATE c = <value> WHERE c IS NULL` → MODIFY sequence.
- Column `DEFAULT`s are not emitted on CREATE TABLE / ADD COLUMN (the generator's
  `nullableTypeWrapper` branch skips them along with `NOT NULL`) — known gap.
- **No table-level `PRIMARY KEY` constraint.** ClickHouse only allows `CHECK` /
  `ASSUME` inside the column list; `CONSTRAINT PRIMARY_KEY PRIMARY KEY (id)` is
  `Syntax error … Expected one of: CHECK, ASSUME`. `inlinePrimaryKeyConstraint`
  is false. Logical PK columns (and captured `orderBy`) become
  `ENGINE = MergeTree ORDER BY id` via `createTableSuffix`. A composite logical
  PK (`order_id, coupon_id`) is `ORDER BY (order_id, coupon_id)` — ClickHouse
  MergeTree supports multi-column keys that way, not as a table constraint.
  When the logical PK is a prefix of a longer `orderBy`, ClickHouse also gets
  `PRIMARY KEY id` on the engine clause (not inside the column list). A captured
  `engine` (e.g. `ReplacingMergeTree`) is used as-is; no key → `ORDER BY tuple()`.
  **ORDER BY / PRIMARY KEY identifiers are quoted** (`ident`) unless they came
  from `system.tables.sorting_key` (`orderByFromCatalog: true`) — that value is
  already valid SQL (expressions, `tuple()`, a name ClickHouse quoted itself)
  and must stay verbatim. An unmarked key is a column name from
  `system.columns.is_in_sorting_key` and must not reach the ENGINE clause raw
  (a name containing `)` would close the clause and append DDL).
- Changing PK / ENGINE / ORDER BY in place is impossible — `dropPrimaryKeyStatements`,
  `addPrimaryKeyStatements`, and `engineChangeStatements` emit `-- review:` to
  recreate the table, never `ALTER TABLE … ADD PRIMARY KEY`.
- Provider reads `system.tables.engine / sorting_key / primary_key` plus
  `system.columns.is_in_primary_key / is_in_sorting_key`. Compare treats engine
  and ORDER BY as table-level changes; other dialects omit those fields and
  stay UNCHANGED.
- No traditional indexes/triggers/FKs — those hooks are absent by design.
- No transactions: the adapter's begin/commit/rollback are no-ops, so
  `clickhouse.settings.ts` sets `transactions: false` (as Redis and MongoDB do).
  `POST /sql/execute` refuses `transaction: true` there and the editor runs the
  batch statement by statement with a warning. `POST /data-migrate/execute`
  refuses `useTransaction: true` the same way, and Data migrate shows its
  Transaction checkbox off and disabled.

### Wire-compatible variants — CockroachDB / YugabyteDB / TiDB
- **CockroachDB `ALTER COLUMN … TYPE`:** an explicit `USING` forces a column rewrite, and a rewrite is refused for a column in an index ("not supported for columns that are part of an index"). Without `USING`, lengthening a string is a metadata change. General conversions need `SET enable_experimental_alter_column_type_general = true`.
- **CockroachDB** (`cockroachDb/`) and **YugabyteDB** (`yugabyteDb/`) are PostgreSQL
  wire/catalog compatible: their `.sql-dialect.ts` **re-exports `postgresSqlDialect`**,
  their provider **subclasses `PostgresProvider`** (only `provider` id differs), and
  they alias the **`pg` adapter** in `adapter-registry.ts`.
- **TiDB** (`tiDb/`) is MySQL compatible: `.sql-dialect.ts` **re-exports `mysqlSqlDialect`**,
  provider **subclasses `MysqlProvider`**, aliases the **`mysql2` adapter**.
- Only settings differ (label + default port: Cockroach 26257, Yugabyte 5433, TiDB 4000).
  Exceptions in `CockroachDbProvider` (2026-12-20):
  - **Stored definitions name the database.** CockroachDB keeps a view as
    `SELECT … FROM foxdb.demo_a.products`; the generator re-pointed the schema
    but kept `foxdb.`, so the view read the source database (or failed: cross-
    database view references are refused). `loadSchema` strips
    `<current database>.` from three-part names in view, materialized-view and
    routine definitions (string literals skipped). Checked live: the views
    create on another database and reference it.
  - **System schemas.** `crdb_internal` (not `pg_`-prefixed) came through the
    PostgreSQL schema filter; `listSchemas` hides `crdb_internal`,
    `pg_extension`, `information_schema` and `pg_catalog`.
  - **Sessions and server views.** `pg_stat_activity` is always empty;
    sessions come from `crdb_internal.cluster_sessions` (`session_end IS
    NULL`). `crdb_internal.cluster_settings` and `kv_node_status` are
    restricted to admin users.
  - **Access grid.** CockroachDB shares PostgreSQL's GRANT syntax
    (`accessFamily` stays `postgres` for the emitters) but not its per-object
    privileges, so `object-grid.ts` looks it up as `cockroachdb` (checked on
    v26.4): tables take SELECT/INSERT/UPDATE/DELETE/REFERENCES/TRIGGER/DROP;
    views SELECT/REFERENCES/DROP (views are read-only — INSERT into one is
    42809); routines EXECUTE only. ALTER and INDEX are not privileges (schema
    changes need CREATE on the table).
- **TiDB `information_schema.STATISTICS.NON_UNIQUE` is a VARCHAR**: mysql2 returns
  `"0"` / `"1"` where MySQL returns `0` / `1`. The shared MySQL provider compares
  it as a number; `=== 0` read every TiDB UNIQUE index as plain, so the
  migration emitted `CREATE INDEX` (duplicates then went in) and Index Advisor,
  Index Management and the Health Scorecard offered to drop unique indexes.
- These have **no per-dialect DDL overrides yet** — they inherit the base strategy.
  Add method overrides on the subclass (as `MariadbProvider` refines roles/sequences)
  or a standalone `.sql-dialect.ts` only when a real divergence surfaces.

### DuckDB (`duckDb/duckdb.sql-dialect.ts`, full provider)
- **Any index on a table blocks every `ALTER` on it** — a rename of an unrelated column included ("Cannot alter entry … entries that depend on it"). A primary key does not. `duckdb_indexes()` is read without its columns, so an index cannot be rebuilt from the model; Rename Column refuses and names the indexes.
- Embedded (file path connection, like SQLite) but schema-aware with Postgres-
  flavored SQL. Introspects via `information_schema` + `duckdb_constraints()` /
  `duckdb_indexes()` / `duckdb_views()` / `duckdb_sequences()` / `duckdb_types()`.
- No triggers/stored procedures/functions (those maps are empty).
- Enum introspection: filter `duckdb_types()` to `logical_type='ENUM' AND labels
  IS NOT NULL AND type_name<>'enum'` — DuckDB also lists an anonymous `enum` type
  (null labels) per enum-typed column.
- `duckdb_views().sql` is the FULL `CREATE VIEW … AS <body>` — the provider strips
  the header so `definition` is just the body (else the generator double-CREATEs).
- No `GENERATED … AS IDENTITY` (uses sequences), so `identityClause` returns ''.
  Types render UPPERCASE DuckDB names; binary is BLOB (not bytea).

### Redis / MongoDB (SQL subset, `parseSqlSubset`)
- **Multi-row INSERT is supported.** MongoDB runs it as one ordered
  `insertMany`; Redis resolves every row before the first `HSET`, so a bad row
  writes nothing.
- **MongoDB dotted columns are nested paths** in every clause (`WHERE`,
  `ORDER BY`, `SET`, projection). INSERT builds nested documents from them and
  refuses overlapping paths (`a` and `a.b` in one row); a SELECT returns a
  named dotted column under that dotted name.
- **MongoDB connection string**: `authSource` is the saved value, else `admin`.

## Adding a dialect — checklist

1. Create `providers/<name>/<name>.sql-dialect.ts` with `makeDialectTypeFns` tables
   + the 6 required statement hooks.
2. Decide each optional hook from the table above; **default is often wrong** for
   DROP INDEX/TRIGGER/FK and for body-only triggers — verify against real DDL.
3. `modifyColumnStatements` must preserve **nullability + identity** (MODIFY/ALTER
   COLUMN usually replaces the full definition).
4. Register in `modules/dialect/registry.ts` + `adapter-registry.ts`.
   The feature files below live in **`packages/features/src`** (same
   `providers/<name>/` layout), not in this package.
   If the engine has accounts, add `<name>.user-sql.ts` and register it in
   `modules/access/user-sql.registry.ts`. If it has GRANT/REVOKE, add
   `<name>.access-sql.ts` (or re-export an existing emitter) in
   `modules/access/access-sql.registry.ts`. Backup/restore commands live in
   `<name>.backup.ts` and `modules/utilities/backup.registry.ts` — Fox Schema
   writes the commands (shell or SQL); `runsOn` says whether the file lands on
   the client, the database server, or a cloud snapshot. Only a server-side SQL
   backup is ever run (from the panel, after confirmation); add `history` when
   the engine records its backups, so the panel can list them and restore one.
   Restores are never run. Commands must not contain a password.
   Rename Column: `<name>.column-change.ts` in
   `modules/utilities/column-change.registry.ts`. Implement `alterTypeSteps`
   (in-place default) and, if the engine can, `rebuildSteps` + `progressSql`
   (large-table mode). A change it cannot make is `refuse`, not SQL that
   fails there. Omit the engine to answer "not yet".
5. Say how the engine lexes SQL in `modules/sql-text/sql-readings.ts`: its
   comments, quotes, escapes and name characters, and every reading a server
   setting can switch it to. The permission gate classifies each statement
   under all of them. A dialect missing there gets every reading of every
   dialect, which is safe but slow.
6. Add a round-trip test in `type-mapping.test.ts` and a generator assertion.
7. Run `npx vitest run` (repo root) + `cd apps/web && npx tsc --noEmit`.
