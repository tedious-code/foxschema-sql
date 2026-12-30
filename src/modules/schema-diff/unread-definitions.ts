/**
 * Fox Schema (@foxschema/sql)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * Objects whose text the connected user was not allowed to see.
 *
 * Most catalogs list a routine, view or trigger to a user who may not read it,
 * with an empty text. Two empty texts compare equal, so a routine that differs
 * read as UNCHANGED and nobody was told. This names them instead.
 */
import type { TableDiff } from '../../interfaces/index.js';

type Kind = 'Routines' | 'Views' | 'Triggers';
type Side = 'source' | 'target';

/**
 * Not MQT: the Db2 provider never loads an MQT's query, whatever the user's
 * rights, so a missing text there says nothing about privileges.
 */
const KIND_OF: Partial<Record<TableDiff['objectType'], Kind>> = {
  FUNCTION: 'Routines',
  PROCEDURE: 'Routines',
  VIEW: 'Views',
  TRIGGER: 'Triggers',
};

const SQL_SERVER_RIGHT = 'may lack VIEW DEFINITION, or they were created WITH ENCRYPTION';

/** What to grant, where it is known. Finishes the sentence "the connected user …". */
const MISSING_RIGHT: Record<string, Partial<Record<Kind, string>>> = {
  mysql: {
    Routines: 'may lack SHOW_ROUTINE (MySQL 8.0.20 or later) or SELECT on *.*',
    Views: 'may lack SHOW VIEW',
  },
  mariadb: {
    Routines: 'may lack SHOW CREATE ROUTINE (MariaDB 11.3 or later) or SELECT on mysql.proc',
    Views: 'may lack SHOW VIEW',
  },
  sqlserver: { Routines: SQL_SERVER_RIGHT, Views: SQL_SERVER_RIGHT, Triggers: SQL_SERVER_RIGHT },
  azuresql: { Routines: SQL_SERVER_RIGHT, Views: SQL_SERVER_RIGHT, Triggers: SQL_SERVER_RIGHT },
};

const isUnread = (side: { definition?: string | null } | undefined): boolean => !!side && !side.definition?.trim();

function unreadOn(side: Side, diffs: TableDiff[]): Map<Kind, string[]> {
  const found = new Map<Kind, string[]>();
  const add = (kind: Kind, name: string) => found.set(kind, [...(found.get(kind) ?? []), name]);
  for (const diff of diffs) {
    // Only pairs: an object that is on one side alone is not called unchanged.
    if (!diff.sourceTable || !diff.targetTable) continue;
    const kind = KIND_OF[diff.objectType];
    const object = side === 'source' ? diff.sourceTable : diff.targetTable;
    if (kind && isUnread(object)) add(kind, object.name);
    for (const trigger of diff.triggerDiffs ?? []) {
      if (trigger.source && trigger.target && isUnread(trigger[side])) add('Triggers', trigger[side]!.name);
    }
  }
  return found;
}

/** One warning per side and kind of object, naming every object that could not be read. */
export function unreadDefinitionWarnings(diffs: TableDiff[], dialects: { source?: string; target?: string }): string[] {
  return (['source', 'target'] as const).flatMap((side) => {
    const dialect = dialects[side]?.toLowerCase() ?? '';
    return [...unreadOn(side, diffs)].map(([kind, names]) => {
      const right = MISSING_RIGHT[dialect]?.[kind] ?? 'may lack the right to see their definition';
      return (
        `${side === 'source' ? 'Source' : 'Target'} — ${kind} could not be read${dialect ? ` for ${dialect}` : ''}, ` +
        `so Fox cannot tell whether they differ: ${names.join(', ')}. The connected user ${right}.`
      );
    });
  });
}
