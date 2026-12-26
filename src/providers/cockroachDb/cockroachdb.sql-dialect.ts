import type { CanonicalType, SqlDialect } from '../../modules/dialect/sql-dialect.interface.js';
import { postgresSqlDialect } from '../postgres/postgres.sql-dialect.js';

/**
 * CockroachDB is Postgres wire-compatible for most DDL, but its PL/pgSQL support
 * is incomplete: `CREATE TEMP TABLE … ON COMMIT DROP` and `FOR r IN SELECT … LOOP`
 * inside `DO` blocks both fail. The Postgres dependent-view drop/recreate guard
 * relies on those, so Cockroach skips it (return null) — callers still migrate
 * views as separate ADDED/MODIFIED objects when they are in scope.
 */
export const cockroachDbSqlDialect: SqlDialect = {
  ...postgresSqlDialect,

  // Two renderings PostgreSQL takes and Cockroach does not: `integer` means
  // INT8 here, so the column came back as bigint and every later migration
  // tried to retype it (refused on an identity column); and a precision above
  // 6 is an error instead of a notice.
  renderType(t: CanonicalType) {
    if (t.base === 'integer') return { sql: 'int4' };
    if ((t.base === 'time' || t.base === 'timestamp' || t.base === 'timestamptz') && (t.length ?? 0) > 6) {
      return {
        ...postgresSqlDialect.renderType({ ...t, length: 6 }),
        warning: `${t.base} fractional seconds capped at 6; source precision ${t.length} narrowed`,
      };
    }
    return postgresSqlDialect.renderType(t);
  },

  dropDependentViewsBlock(): null {
    return null;
  },

  recreateDependentViewsBlock(): null {
    return null;
  },

  // pg_catalog reports the pseudo-collation "default" for unset collatable
  // columns; Cockroach rejects `COLLATE "default"` ("invalid locale default").
  columnCollateClause(collation: string): string {
    if (!collation || collation.toLowerCase() === 'default') return '';
    return postgresSqlDialect.columnCollateClause!(collation);
  },
};
