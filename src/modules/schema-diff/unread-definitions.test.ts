import { describe, it, expect } from 'vitest';
import { CompareModule } from './compare.module.js';
import type { TableSchema } from '../../interfaces/index.js';

const object = (objectType: TableSchema['objectType'], name: string, definition?: string): TableSchema => ({
  name, objectType, definition, columns: [], indices: [], foreignKeys: [],
});
const fn = (name: string, definition?: string) => object('FUNCTION', name, definition);
const compare = (source: TableSchema[], target: TableSchema[], dialect = 'mariadb') =>
  new CompareModule().compare(source, target, { source: dialect, target: dialect });

describe('a definition the connected user may not read', () => {
  it('is named on both sides, with the missing right, instead of passing as unchanged', async () => {
    const { warnings } = await compare([fn('fn_get_discount')], [fn('fn_get_discount')]);
    expect(warnings).toEqual([
      expect.stringMatching(/^Source — Routines could not be read for mariadb.*: fn_get_discount\. .*SHOW CREATE ROUTINE/),
      expect.stringMatching(/^Target — Routines could not be read for mariadb.*: fn_get_discount\. .*SHOW CREATE ROUTINE/),
    ]);
  });

  it('is named when only one side could not be read', async () => {
    const readable = fn('f', 'CREATE FUNCTION f() RETURNS int RETURN 1');
    expect((await compare([readable], [fn('f')])).warnings).toEqual([expect.stringMatching(/^Target — Routines/)]);
    expect((await compare([fn('f')], [readable])).warnings).toEqual([expect.stringMatching(/^Source — Routines/)]);
  });

  it('covers views, whose text MySQL gives as an empty string, and procedures', async () => {
    const side = () => [object('VIEW', 'v_a', ''), object('PROCEDURE', 'sp_a')];
    const text = (await compare(side(), side(), 'mysql')).warnings!.join('\n');
    expect(text).toMatch(/Views could not be read for mysql.*: v_a\. .*SHOW VIEW/);
    expect(text).toMatch(/Routines could not be read for mysql.*: sp_a\. .*SHOW_ROUTINE/);
  });

  it('covers triggers, which are listed under their table', async () => {
    const orders = (): TableSchema => ({ ...object('TABLE', 'orders'), triggers: [{ name: 'trg_audit' }] });
    const { warnings } = await compare([orders()], [orders()], 'sqlserver');
    expect(warnings![0]).toMatch(/Triggers could not be read for sqlserver.*: trg_audit\. .*VIEW DEFINITION/);
  });

  it('says nothing when all was read, or for an object on one side only', async () => {
    const f = () => fn('f', 'CREATE FUNCTION f() RETURNS int RETURN 1');
    const result = await compare([f(), object('TABLE', 't'), fn('only_here')], [f(), object('TABLE', 't')]);
    expect(result.warnings).toBeUndefined();
  });

  it('does not blame the user for an MQT, whose query the Db2 provider never loads', async () => {
    expect((await compare([object('MQT', 'm')], [object('MQT', 'm')], 'db2')).warnings).toBeUndefined();
  });
});
