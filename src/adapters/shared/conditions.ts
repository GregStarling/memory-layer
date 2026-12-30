import { normalizeScope, type MemoryScope, type ScopeLevel } from '../../contracts/identity.js';
import { PRIVATE_TO, SHARED_WITH } from './visibility.js';

/** A condition on rows, with what belongs in its question marks. */
export interface Condition {
  clause: string;
  params: unknown[];
}

const PLACE = [
  'tenant_id',
  'system_id',
  'workspace_id',
  'collaboration_id',
  'scope_id',
] as const;
const LEVELS: Record<ScopeLevel, ReadonlyArray<(typeof PLACE)[number]>> = {
  tenant: ['tenant_id'],
  system: ['tenant_id', 'system_id'],
  workspace: ['tenant_id', 'workspace_id'],
  scope: PLACE,
};

export const SCOPE_WHERE = PLACE.map((column) => `${column} = ?`).join(' AND ');

/** The rows of a scope, or all that lie at a level around it. `at` goes before their columns. */
export function within(scope: MemoryScope, level: ScopeLevel = 'scope', at = ''): Condition {
  const asked = normalizeScope(scope);
  const columns = LEVELS[level] ?? PLACE;
  return {
    clause: columns.map((column) => `${at}${column} = ?`).join(' AND '),
    params: columns.map((column) => asked[column]),
  };
}

/** What the scope may see at a level, as `isBaseVisible` has it. */
export function visibleAt(
  scope: MemoryScope,
  level: ScopeLevel,
  visibility = 'visibility_class',
  at = '',
): Condition {
  const reader = normalizeScope(scope);
  const { clause, params } = within(scope, level, at);
  const sharing = (columns: ReadonlyArray<(typeof PLACE)[number]>): string => {
    params.push(...columns.map((column) => reader[column]));
    return columns.map((column) => ` AND ${at}${column} = ?`).join('');
  };
  const known = Object.keys(SHARED_WITH).join("', '");
  // Most rows are private, so that is asked first.
  const classes = [
    `(COALESCE(${visibility}, 'private') NOT IN ('${known}')${sharing(PRIVATE_TO)})`,
    ...Object.entries(SHARED_WITH).map(([name, columns]) => {
      const isJoined = name === 'shared_collaboration' ? ` AND ${at}collaboration_id <> ''` : '';
      return `(${visibility} = '${name}'${sharing(columns)}${isJoined})`;
    }),
  ];
  return { clause: `${clause} AND (${classes.join(' OR ')})`, params };
}
