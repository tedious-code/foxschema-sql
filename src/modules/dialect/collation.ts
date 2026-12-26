import { resolveDialect } from './registry.js';

/** Collations only MySQL 8 (`_0900_`) or only MariaDB (`uca1400`) has. */
const ONE_ENGINE_COLLATION = /_0900_|uca1400/i;

/**
 * The collation to write for a column moved from `source` to `target`, or
 * undefined to leave the target its own default. Collation names do not exist
 * outside their engine's family, and MySQL and MariaDB each have default ones
 * the other refuses.
 */
export function portableCollation(collation: string | undefined, source?: string, target?: string): string | undefined {
  if (!collation || !source || !target || source.toLowerCase() === target.toLowerCase()) return collation || undefined;
  if (resolveDialect(source) !== resolveDialect(target)) return undefined;
  return ONE_ENGINE_COLLATION.test(collation) ? undefined : collation;
}
