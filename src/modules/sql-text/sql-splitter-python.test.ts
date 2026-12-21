/**
 * Fox Schema (@foxschema/sql)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  checkStatement,
  findCodeFences,
  isCodeCellKind,
  isNodeCodeCellKind,
  isPythonCodeCellKind,
  parseCodeCell,
  splitSqlStatements,
} from './sql-splitter.js';

describe('Python code-cell fences (-- @py / -- @python)', () => {
  it('splits -- @py and -- @python fences as opaque py statements', () => {
    const doc = [
      'SELECT 1 AS id;',
      '-- @py',
      'x = 1; y = 2',
      '[{"sum": x + y}]',
      '-- @end',
      '-- @python',
      'print("hi")',
      '-- @end',
    ].join('\n');

    const stmts = splitSqlStatements(doc);
    expect(stmts).toHaveLength(3);
    expect(stmts[0].kind).toBe('sql');
    expect(stmts[1].kind).toBe('py');
    expect(stmts[1].terminated).toBe(true);
    expect(stmts[2].kind).toBe('py');
    expect(stmts[2].terminated).toBe(true);
  });

  it('parses body and classifies py kind accurately', () => {
    const cell = parseCodeCell('-- @py\n[{"ok": True}]\n-- @end');
    expect(cell).toEqual({ kind: 'py', body: '[{"ok": True}]', closed: true });
    expect(isCodeCellKind('py')).toBe(true);
    expect(isPythonCodeCellKind('py')).toBe(true);
    expect(isNodeCodeCellKind('py')).toBe(false);
    expect(findCodeFences('-- @python\n1 + 1\n-- @end')).toHaveLength(1);
    expect(checkStatement({ text: '-- @py\n[{"ok": True}]\n-- @end', terminated: true, kind: 'py' })).toEqual({
      level: 'ok',
      reasons: [],
    });
  });
});
