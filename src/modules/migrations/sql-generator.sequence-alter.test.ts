import { describe, it, expect } from 'vitest';
import { SqlGeneratorModule } from './sql-generator.module.js';
import type { SequenceInfo, TableDiff, TableSchema } from '../../interfaces/index.js';

/**
 * ALTER SEQUENCE carries only the clauses that changed. Restating unchanged
 * ones is not harmless: on MariaDB any ALTER SEQUENCE discards the cached
 * block, and a restated START/RESTART used to move the live value.
 *
 * Oracle's catalog has no start column (ALL_SEQUENCES), so an Oracle sequence's
 * start is unknown: never compared, never emitted, and a CREATE on Oracle leaves
 * START WITH out so Oracle uses its own default (MINVALUE ascending, MAXVALUE
 * descending).
 */
const seq = (name: string, sequence: SequenceInfo): TableSchema => ({
  name, objectType: 'SEQUENCE', columns: [], indices: [], foreignKeys: [], sequence,
});

const modified = (source: SequenceInfo, target: SequenceInfo): TableDiff => ({
  tableName: 'S', objectType: 'SEQUENCE', status: 'MODIFIED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
  sourceTable: seq('s', source), targetTable: seq('s', target),
});

const added = (source: SequenceInfo): TableDiff => ({
  tableName: 'S', objectType: 'SEQUENCE', status: 'ADDED', columnDiffs: [], indexDiffs: [], foreignKeyDiffs: [],
  sourceTable: seq('s', source),
});

const sqlFor = (diff: TableDiff, target: string, source = target): string[] =>
  new SqlGeneratorModule()
    .generateMigrationPlan([diff], target, { sourceDialect: source, targetDialect: target })
    .flatMap((s) => s.statements);

const base: SequenceInfo = { start: '1', increment: '1', minValue: '1', maxValue: '1000', cycle: false, cache: 20 };

const changes: Array<[string, SequenceInfo, RegExp]> = [
  ['INCREMENT', { increment: '5' }, /INCREMENT BY 5/],
  ['MINVALUE', { minValue: '0' }, /MINVALUE 0/],
  ['MAXVALUE', { maxValue: '5000' }, /MAXVALUE 5000/],
  ['CYCLE', { cycle: true }, / CYCLE;$/],
  ['CACHE', { cache: 50 }, /CACHE 50/],
];
/** Every clause an ALTER SEQUENCE can carry, keyed like `changes`. */
const clauses: Record<string, RegExp> = {
  INCREMENT: /INCREMENT BY/, MINVALUE: /MINVALUE/, MAXVALUE: /MAXVALUE/, CYCLE: /CYCLE/, CACHE: /CACHE/,
  START: /START WITH/, RESTART: /RESTART/, AS: / AS /,
};

describe('ALTER SEQUENCE is diff-minimal', () => {
  for (const dialect of ['postgres', 'cockroachdb', 'mariadb', 'sqlserver', 'db2', 'oracle']) {
    for (const [label, change, expected] of changes) {
      it(`${dialect}: a ${label}-only change emits only that clause`, () => {
        const alters = sqlFor(modified({ ...base, ...change }, base), dialect).filter((s) => /ALTER SEQUENCE/.test(s));
        expect(alters).toHaveLength(1);
        expect(alters[0]).toMatch(expected);
        for (const [name, clause] of Object.entries(clauses)) {
          if (name !== label) expect(alters[0], `${label} change restated ${name}`).not.toMatch(clause);
        }
      });
    }

    it(`${dialect}: an unchanged sequence emits no ALTER`, () => {
      expect(sqlFor(modified({ ...base, dataType: 'bigint' }, { ...base, dataType: 'BIGINT' }), dialect).filter((s) => /ALTER SEQUENCE/.test(s))).toEqual([]);
    });
  }

  it('postgres: an INCREMENT-only change is exactly one clause', () => {
    expect(sqlFor(modified({ ...base, increment: '5', dataType: 'bigint' }, { ...base, dataType: 'bigint' }), 'postgres')).toContain('ALTER SEQUENCE s INCREMENT BY 5;');
  });

  it('mariadb: START WITH only when the start differs, never RESTART', () => {
    const [alter] = sqlFor(modified({ ...base, start: '100' }, base), 'mariadb');
    expect(alter).toBe('ALTER SEQUENCE s START WITH 100;');
  });
});

describe('Oracle sequence start is unknown', () => {
  it('Oracle → PostgreSQL: an unknown source start is not a difference', () => {
    const stmts = sqlFor(modified({ ...base, start: undefined }, base), 'postgres', 'oracle');
    expect(stmts.join('\n')).not.toMatch(/START WITH|review/);
    expect(stmts.filter((s) => /ALTER SEQUENCE/.test(s))).toEqual([]);
  });

  it('PostgreSQL → Oracle: an unknown target start is not a difference', () => {
    const stmts = sqlFor(modified({ ...base, start: '100' }, { ...base, start: undefined }), 'oracle', 'postgres');
    expect(stmts.join('\n')).not.toMatch(/START WITH|review/);
  });

  it('CREATE SEQUENCE on Oracle keeps a known start and omits only an unknown one (ascending and descending)', () => {
    // PostgreSQL START WITH 100000 must survive: starting at 1 would collide with migrated ids
    const asc = sqlFor(added({ ...base, start: '100000', dataType: 'bigint' }), 'oracle', 'postgres').join('\n');
    expect(asc).toMatch(/CREATE SEQUENCE s START WITH 100000 INCREMENT BY 1/);
    expect(asc).not.toMatch(/ AS bigint/);
    // An Oracle source has no start: Oracle applies its own (MAXVALUE when descending)
    const desc = sqlFor(added({ increment: '-1', minValue: '-999', maxValue: '-1', cycle: false, cache: 20 }), 'oracle').join('\n');
    expect(desc).toContain(`CREATE SEQUENCE "s" INCREMENT BY -1 MINVALUE -999 MAXVALUE -1 NOCYCLE CACHE 20`);
    expect(desc).not.toMatch(/START WITH/);
  });

  // Oracle 19c / 21c reject CREATE … IF NOT EXISTS (ORA-00922); only 23ai has it.
  it('CREATE SEQUENCE on Oracle runs on every version and tolerates an existing sequence', () => {
    const stmt = sqlFor(added({ ...base, start: '5' }), 'oracle', 'postgres').find((s) => /CREATE SEQUENCE/.test(s))!;
    expect(stmt).not.toMatch(/IF NOT EXISTS/);
    expect(stmt).toBe(
      "BEGIN\n  EXECUTE IMMEDIATE 'CREATE SEQUENCE s START WITH 5 INCREMENT BY 1 MINVALUE 1 MAXVALUE 1000 NOCYCLE CACHE 20';\n" +
        'EXCEPTION\n  WHEN OTHERS THEN IF SQLCODE != -955 THEN RAISE; END IF;\nEND;'
    );
  });

  it('PostgreSQL → Oracle: CACHE 1 becomes NOCACHE (Oracle needs at least 2)', () => {
    expect(sqlFor(added({ ...base, cache: 1 }), 'oracle', 'postgres').join('\n')).toMatch(/NOCACHE/);
    expect(sqlFor(modified({ ...base, cache: 1 }, base), 'oracle', 'postgres').join('\n')).toMatch(/ALTER SEQUENCE s NOCACHE;/);
  });

  it('Oracle → PostgreSQL: CREATE keeps no start, so PostgreSQL picks its own default too', () => {
    const create = sqlFor(added({ increment: '-1', minValue: '-999', maxValue: '-1', cycle: false, cache: 20 }), 'postgres', 'oracle').join('\n');
    expect(create).toBe('CREATE SEQUENCE IF NOT EXISTS s INCREMENT BY -1 MINVALUE -999 MAXVALUE -1 NO CYCLE CACHE 20;');
  });
});
