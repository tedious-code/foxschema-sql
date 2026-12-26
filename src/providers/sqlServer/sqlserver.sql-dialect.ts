import type { SqlDialect, ColumnSpec } from '../../modules/dialect/sql-dialect.interface.js';
import type { IndexInfo, TableSchema } from '../../interfaces/index.js';
import {
  makeDialectTypeFns,
  plain,
  sized,
  sizedOr,
  decimalAsOr,
  temporalAs,
  warn,
  tokenizeType,
  type RenderRule,
} from '../../modules/dialect/type-mapping.js';

/** NCHAR and NVARCHAR take at most 4000 characters; longer text needs (max). */
const unicodeText = (kw: string, unsized: string, unsizedWarning?: string): RenderRule => (t) => {
  if (!t.length) return unsizedWarning ? { sql: unsized, warning: unsizedWarning } : unsized;
  if (t.length <= 4000) return `${kw}(${t.length})`;
  return { sql: 'nvarchar(max)', warning: `${kw} holds at most 4000 characters; ${t.length} mapped to nvarchar(max)` };
};

const types = makeDialectTypeFns({
  label: 'SQL Server',
  parseMap: {
    bit: 'boolean',
    tinyint: 'smallint',
    smallint: 'smallint',
    int: 'integer',
    bigint: 'bigint',
    decimal: 'decimal',
    numeric: 'decimal',
    // MONEY / SMALLMONEY are fixed-scale decimals (19,4) / (10,4). Mapping them
    // to bare `decimal` used to drop that size: MySQL then created DECIMAL(10,0)
    // and silently truncated currency on cross-dialect migrate.
    money: 'decimal',
    smallmoney: 'decimal',
    real: 'real',
    float: 'double',
    char: 'char',
    nchar: 'char',
    // (max) variants are unbounded LOBs → text
    varchar: (tok) => (tok.lengthIsMax ? 'text' : 'varchar'),
    nvarchar: (tok) => (tok.lengthIsMax ? 'text' : 'varchar'),
    text: 'text',
    ntext: 'text',
    binary: 'binary',
    varbinary: (tok) => (tok.lengthIsMax ? 'blob' : 'varbinary'),
    image: 'blob',
    date: 'date',
    time: 'time',
    datetime: 'timestamp',
    datetime2: 'timestamp',
    smalldatetime: 'timestamp',
    datetimeoffset: 'timestamptz',
    uniqueidentifier: 'uuid',
    xml: 'xml',
  },
  renderMap: {
    boolean: plain('bit'),
    smallint: plain('smallint'),
    integer: plain('int'),
    bigint: plain('bigint'),
    decimal: decimalAsOr(
      'decimal',
      'decimal(38,18)',
      'SQL Server bare decimal is decimal(18,0); unsized source decimal mapped to decimal(38,18) — review precision/scale'
    ),
    real: plain('real'),
    double: plain('float'),
    // NCHAR / NVARCHAR: these render types coming from another engine, where
    // text is Unicode. CHAR / VARCHAR store what their code page lacks as `?`.
    char: unicodeText('nchar', 'nchar'),
    varchar: unicodeText('nvarchar', 'nvarchar(255)', 'SQL Server NVARCHAR needs a length; defaulted to nvarchar(255)'),
    text: plain('nvarchar(max)'),
    binary: sized('binary'),
    varbinary: sizedOr('varbinary', 'varbinary(max)'),
    blob: plain('varbinary(max)'),
    date: plain('date'),
    time: temporalAs('time'),
    timestamp: temporalAs('datetime2'),
    timestamptz: temporalAs('datetimeoffset'),
    uuid: plain('uniqueidentifier'),
    json: warn('nvarchar(max)', 'SQL Server has no json type; mapped to nvarchar(max)'),
    xml: plain('xml'),
  },
});

/**
 * Attach sizes the bare parse map cannot express:
 * - MONEY / SMALLMONEY fixed decimal precision
 * - datetime (~ms) / smalldatetime (minutes) / default datetime2|time|datetimeoffset(7)
 *   when the catalog omits the scale parenthetical
 */
function parseSqlServerType(raw: string) {
  const parsed = types.parseType(raw);
  const name = tokenizeType(raw).name;
  if (parsed.base === 'decimal' && parsed.precision === undefined) {
    if (name === 'money') return { ...parsed, precision: 19, scale: 4 };
    if (name === 'smallmoney') return { ...parsed, precision: 10, scale: 4 };
  }
  if (parsed.length !== undefined) return parsed;
  if (name === 'datetime') return { ...parsed, length: 3 };
  if (name === 'smalldatetime') return { ...parsed, length: 0 };
  if (name === 'datetime2' || name === 'time' || name === 'datetimeoffset') {
    return { ...parsed, length: 7 };
  }
  return parsed;
}

/** `value` as the inside of a T-SQL string literal. */
function sqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * A T-SQL variable name unique to one statement's purpose.
 *
 * The executor runs each statement as its own batch, but the downloadable
 * script has no GO separators, so SSMS runs it as one batch — and a second
 * `DECLARE @df` there is Msg 134 ("variable name has already been declared").
 * The name is derived from what the statement touches (FNV-1a of table, column
 * and role), so the same script always gets the same names.
 */
function tsqlVariable(prefix: string, ...parts: string[]): string {
  let hash = 0x811c9dc5;
  for (const ch of parts.join('\u0000')) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `@${prefix}_${hash.toString(36)}`;
}

/**
 * T-SQL that drops the default constraint bound to a column, if there is one,
 * leaving its name in `df` (and, with `dd`, its expression there). Defaults
 * are system-named (DF__…), so the name is looked up. `colName` arrives ready
 * to emit — bracketed when it has to be — while `sys.columns` holds the bare
 * name.
 */
function dropDefaultConstraintSql(tableName: string, colName: string, df: string, dd?: string): string {
  const bare = /^\[.*\]$/s.test(colName) ? colName.slice(1, -1).replace(/\]\]/g, ']') : colName;
  return (
    (dd
      ? `DECLARE ${df} sysname, ${dd} nvarchar(max); SELECT ${df} = dc.name, ${dd} = dc.definition FROM sys.default_constraints dc `
      : `DECLARE ${df} sysname; SELECT ${df} = dc.name FROM sys.default_constraints dc `) +
    `JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id ` +
    `WHERE dc.parent_object_id = OBJECT_ID('${sqlLiteral(tableName)}') AND c.name = '${sqlLiteral(bare)}'; ` +
    `IF ${df} IS NOT NULL EXEC('ALTER TABLE ${sqlLiteral(tableName)} DROP CONSTRAINT [' + ${df} + ']');`
  );
}

export const sqlServerSqlDialect: SqlDialect = {
  identityClause(c: ColumnSpec): string {
    return c.identity ? ` IDENTITY(1,1)` : '';
  },

  // Brackets are the T-SQL form and work regardless of QUOTED_IDENTIFIER, which
  // ANSI double quotes do not. A closing bracket inside the name is doubled.
  /**
   * SQL Server has no GRANT form for role membership at all — `GRANT role TO
   * user` is a syntax error. Membership is an ALTER ROLE, and `sp_addrolemember`
   * is deprecated.
   */
  roleMemberStatement(role, member, _memberType, action) {
    const verb = action === 'grant' ? 'ADD' : 'DROP';
    return `ALTER ROLE ${role} ${verb} MEMBER ${member};`;
  },

  quoteIdentifier(name: string): string {
    return `[${name.replace(/]/g, ']]')}]`;
  },

  addColumnStatement(tableName: string, colDef: string): string {
    return `ALTER TABLE ${tableName} ADD ${colDef};`;
  },

  modifyColumnStatements(tableName: string, colName: string, col: ColumnSpec, _currentNullable?: boolean, context?: { defaultWillBeSet?: boolean }): string[] {
    const nullClause = col.nullable ? ' NULL' : ' NOT NULL';
    const identity = col.identity ? ' IDENTITY(1,1)' : '';
    const collateClause = col.collation ? ` COLLATE ${col.collation}` : '';
    const alter = `ALTER TABLE ${tableName} ALTER COLUMN ${colName} ${col.type}${collateClause}${identity}${nullClause};`;
    const df = tsqlVariable('df', tableName, colName, 'modify');
    // The generator sets a new default right after (setDefaultStatements), so
    // the old one is only lifted off. Putting it back first could fail on the
    // new type — `DEFAULT 'N/A'` on what is now an int — after the ALTER ran.
    if (context?.defaultWillBeSet) return [`${dropDefaultConstraintSql(tableName, colName, df)} ${alter}`];
    const dd = tsqlVariable('dd', tableName, colName, 'modify');
    // ALTER COLUMN to another type fails with error 5074 while a default
    // constraint is bound to the column ("The object 'DF__…' is dependent on
    // column"). So the constraint is lifted off and put back unchanged — same
    // name, same expression, read from the catalog — around the ALTER. What
    // the default *should* be is `setDefaultStatements`' business, which the
    // generator calls after this when it differs. One statement, because the
    // executor runs each as its own batch and @df/@dd must survive the ALTER.
    const restore =
      ` IF ${df} IS NOT NULL EXEC('ALTER TABLE ${sqlLiteral(tableName)} ADD CONSTRAINT [' + ${df} + '] DEFAULT ' + ${dd} + ' FOR ${sqlLiteral(colName)}');`;
    return [`${dropDefaultConstraintSql(tableName, colName, df, dd)} ${alter}${restore}`];
  },

  dropColumnStatement(tableName: string, colName: string): string {
    return `ALTER TABLE ${tableName} DROP COLUMN ${colName};`;
  },

  setDefaultStatements(tableName: string, colName: string, defaultValue: string | undefined): string[] {
    // SQL Server defaults are system-named constraints (DF__…), so drop the existing one
    // by looking its name up dynamically (same pattern preDropTableStatements uses for
    // FKs), then add the new default. Emitted as one T-SQL batch — the executor runs each
    // statement as its own batch, so DECLARE/EXEC/ALTER together is fine.
    const dropExisting = dropDefaultConstraintSql(tableName, colName, tsqlVariable('df', tableName, colName, 'default'));
    if (defaultValue === undefined) return [dropExisting];
    return [`${dropExisting} ALTER TABLE ${tableName} ADD DEFAULT ${defaultValue} FOR ${colName};`];
  },

  dropPrimaryKeyStatements(tableName: string, pkName: string | undefined): string[] {
    const constraint = pkName ?? `PK_${tableName.replace(/^.*\./, '')}`;
    return [`ALTER TABLE ${tableName} DROP CONSTRAINT ${constraint};`];
  },

  dropIndexStatement(indexName: string, qualifiedTable: string, index?: IndexInfo): string {
    // A unique-constraint-backing index cannot be dropped with DROP INDEX ("An explicit
    // DROP INDEX is not allowed on index ... used for UNIQUE KEY constraint enforcement").
    // It must be dropped as the constraint it enforces.
    if (index?.constraint) return `ALTER TABLE ${qualifiedTable} DROP CONSTRAINT ${indexName};`;
    return `DROP INDEX ${indexName} ON ${qualifiedTable};`;
  },

  createIndexStatement(index: IndexInfo, qualifiedTable: string): string {
    // Recreate a unique constraint as a constraint (so it round-trips as one), not as a
    // plain unique index — the mirror of dropIndexStatement above.
    if (index.constraint) {
      return `ALTER TABLE ${qualifiedTable} ADD CONSTRAINT ${index.name} UNIQUE (${index.columns.join(', ')});`;
    }
    const uniqueStr = index.unique ? ' UNIQUE' : '';
    const whereClause = index.filter?.trim() ? ` WHERE ${index.filter.trim()}` : '';
    return `CREATE${uniqueStr} INDEX ${index.name} ON ${qualifiedTable} (${index.columns.join(', ')})${whereClause};`;
  },

  dropTriggerStatement(triggerName: string, qualifiedTable: string): string {
    const dot = qualifiedTable.indexOf('.');
    const prefix = dot >= 0 ? qualifiedTable.slice(0, dot + 1) : '';
    return `DROP TRIGGER IF EXISTS ${prefix}${triggerName};`;
  },

  dropForeignKeyStatement(tableName: string, fkName: string): string {
    return `ALTER TABLE ${tableName} DROP CONSTRAINT ${fkName};`;
  },

  createViewStatement(name: string, body: string): string {
    return `CREATE VIEW ${name} AS\n${body}`;
  },

  alterViewStatement(name: string, body: string): string {
    return `ALTER VIEW ${name} AS\n${body}`;
  },

  // SQL Server's user-defined types are alias types (CREATE TYPE name FROM base_type),
  // not DB2's "AS (...) MODE DB2SQL" attribute-list syntax — the generic renderer's
  // fallback is invalid T-SQL. metaType 'D' is set by the provider for every row it
  // reads (sqlserver.provider.ts has no other kind). SQL Server has no ALTER TYPE —
  // a changed type must be dropped and recreated, which the generator's DROP+CREATE
  // path for MODIFIED objects already does by calling this same renderer.
  createTypeStatement(schema: TableSchema): string | null {
    const u = schema.userType ?? {};
    if (!u.sourceType) return null; // fall through to the generic renderer
    return `CREATE TYPE ${schema.name} FROM ${u.sourceType};`;
  },

  // ALTER SEQUENCE has RESTART [WITH] but no START WITH, and RESTART moves the
  // live value. '' makes the generator emit a review note for a START difference.
  alterSequenceRestart(): string {
    return '';
  },

  // SQL Server has no CREATE SEQUENCE IF NOT EXISTS — use an OBJECT_ID existence check.
  wrapCreateSequence(qualifiedName: string, createSql: string): string {
    const escaped = qualifiedName.replace(/'/g, "''");
    return `IF NOT EXISTS (SELECT 1 FROM sys.sequences WHERE object_id = OBJECT_ID(N'${escaped}'))\n  ${createSql}`;
  },

  // SQL Server has no DROP TABLE CASCADE — drop all inbound FK constraints first
  // using a dynamic batch so the DROP TABLE can succeed even when other tables
  // (not in the current migration plan) still reference this one.
  preDropTableStatements(tableName: string): string[] {
    const escaped = tableName.replace(/'/g, "''");
    const v = tsqlVariable('s', tableName, 'predrop');
    return [
      `DECLARE ${v} NVARCHAR(MAX)=N'';` +
      `SELECT ${v}+=N'ALTER TABLE '+QUOTENAME(SCHEMA_NAME(fk.schema_id))+N'.'+QUOTENAME(OBJECT_NAME(fk.parent_object_id))+N' DROP CONSTRAINT '+QUOTENAME(fk.name)+N';'` +
      ` FROM sys.foreign_keys fk WHERE fk.referenced_object_id=OBJECT_ID(N'${escaped}');` +
      `IF ${v}<>N'' EXEC sp_executesql ${v}`,
    ];
  },

  ...types,
  parseType: parseSqlServerType,
};
