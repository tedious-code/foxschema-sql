import { describe, expect, it } from 'vitest';
import { booleanDefault } from './boolean-default.js';

describe('booleanDefault', () => {
  it.each(['1', 'true', 'TRUE', "'1'", "b'1'", '((1))', "('1')", "'t'::boolean", 'true::bool'])('reads %s as true', (v) => {
    expect(booleanDefault(v)).toBe(true);
  });
  it.each(['0', 'false', "'0'", "b'0'", '((0))', "'f'::boolean"])('reads %s as false', (v) => {
    expect(booleanDefault(v)).toBe(false);
  });
  it.each([undefined, null, '', 'NULL', '2', 'is_open()', "'yes'"])('leaves %s alone', (v) => {
    expect(booleanDefault(v)).toBeUndefined();
  });
});
