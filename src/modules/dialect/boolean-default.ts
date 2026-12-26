const TRUE = new Set(['1', 'true', 't']);
const FALSE = new Set(['0', 'false', 'f']);

/**
 * A boolean column's default as a value: engines write the same one as `true`,
 * `1`, `'1'`, `b'1'`, `((1))` or `'t'::boolean`. Undefined for anything else,
 * such as an expression or NULL.
 */
export function booleanDefault(value: string | null | undefined): boolean | undefined {
  let text = (value ?? '').trim().toLowerCase().replace(/::bool(ean)?$/, '').trim();
  while (text.startsWith('(') && text.endsWith(')')) text = text.slice(1, -1).trim();
  text = text.replace(/^b?'([^']*)'$/, '$1');
  if (TRUE.has(text)) return true;
  return FALSE.has(text) ? false : undefined;
}
