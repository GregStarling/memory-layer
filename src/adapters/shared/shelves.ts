import type { NormalizedMemoryScope, ScopeLevel } from '../../contracts/identity.js';

/** What can be searched by its words. */
export const KINDS = {
  fact: { table: 'knowledge_memory', text: 'fact', visibility: 'visibility_class' },
  turn: { table: 'turns', text: 'content', visibility: "''" },
} as const;
export type WordKind = keyof typeof KINDS;

type Column = keyof NormalizedMemoryScope;
export const COLUMNS: Column[] = [
  'tenant_id',
  'system_id',
  'workspace_id',
  'collaboration_id',
  'scope_id',
];
/** What the scopes have in common that a level spans. */
const SPANNED: Record<ScopeLevel, Column[]> = {
  scope: COLUMNS,
  workspace: ['tenant_id', 'workspace_id'],
  system: ['tenant_id', 'system_id'],
  tenant: ['tenant_id'],
};
const LEVELS = Object.keys(SPANNED) as ScopeLevel[];
/** What a text of a class has in common with its readers in other scopes, as in `isBaseVisible`. */
const SHARED = new Map<string, Column[]>([
  ['tenant', ['tenant_id']],
  ['workspace', ['tenant_id', 'workspace_id']],
  ['shared_collaboration', ['tenant_id', 'workspace_id', 'collaboration_id']],
]);

const isShared = (visibility: string, scope: NormalizedMemoryScope): boolean =>
  SHARED.has(visibility) &&
  (visibility !== 'shared_collaboration' || scope.collaboration_id !== '');

/** Names a shelf by the class of its texts and by what their scopes have in common. */
function shelfAt(level: ScopeLevel, visibility: string, scope: NormalizedMemoryScope): string {
  const common = [...SPANNED[level], ...(SHARED.get(visibility) ?? [])];
  const kept = COLUMNS.map((column) => (common.includes(column) ? scope[column] : null));
  return JSON.stringify([SHARED.has(visibility) ? visibility : 'private', ...kept]);
}

/** Where a text belongs: on the shelf of its scope, and on one for the readers at each level. */
export const shelvesOf = (visibility: string, scope: NormalizedMemoryScope): Set<string> =>
  new Set(
    (isShared(visibility, scope) ? LEVELS : (['scope'] as const)).map((level) =>
      shelfAt(level, visibility, scope),
    ),
  );

/** Where all is that the scope may see at a level, or all of its own. No text is on two of them. */
export function shelvesFor(scope: NormalizedMemoryScope, level?: ScopeLevel): string[] {
  const shared = [...SHARED.keys()].filter((visibility) => !level || isShared(visibility, scope));
  return [
    shelfAt('scope', 'private', scope),
    ...shared.map((visibility) => shelfAt(level ?? 'scope', visibility, scope)),
  ];
}
