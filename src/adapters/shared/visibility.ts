import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import type { MemoryVisibilityClass } from '../../contracts/coordination.js';

/**
 * Who may see a row of another scope (Phase 3.6 / P6): what of its place, besides the tenant, a
 * reader has to share. A class that is missing here, such as `private`, needs all of it. The SQL
 * adapters get their conditions from this table too, see `visibleAt` of shared/conditions.
 *
 * It is the ceiling of access, on every read across scopes. The level that is asked for and the view
 * of a context narrow it further, and never show more.
 */
export const SHARED_WITH = {
  tenant: [],
  workspace: ['workspace_id'],
  shared_collaboration: ['workspace_id', 'collaboration_id'],
} as const satisfies Partial<Record<MemoryVisibilityClass, ReadonlyArray<keyof MemoryScope>>>;
export const PRIVATE_TO = ['system_id', 'workspace_id', 'collaboration_id', 'scope_id'] as const;

/** Whether the scope that is reading may see an item of this class and scope. */
export function isBaseVisible(
  visibilityClass: MemoryVisibilityClass,
  itemScope: MemoryScope,
  queryScope: MemoryScope,
): boolean {
  const item = normalizeScope(itemScope);
  const query = normalizeScope(queryScope);
  const isKnown = Object.hasOwn(SHARED_WITH, visibilityClass ?? '');
  const shared = isKnown ? SHARED_WITH[visibilityClass as keyof typeof SHARED_WITH] : PRIVATE_TO;
  // A scope without a collaboration takes part in none.
  if (visibilityClass === 'shared_collaboration' && !item.collaboration_id) return false;
  return (
    item.tenant_id === query.tenant_id &&
    shared.every((column) => item[column] === query[column])
  );
}

/**
 * Derive the base visibility_class of a memory EVENT row for the F4 event-log
 * cross-scope gate. Events have no top-level visibility_class column; they carry
 * the full entity snapshot (incl. fact text) in `payload.after` (or
 * `payload.before` for deletions). Read the snapshot's visibility_class,
 * defaulting to the MOST RESTRICTIVE class (`private`) when absent so an event
 * whose entity has no visibility concept never leaks across scope.
 *
 * SQL adapters MUST mirror this in their cross-scope event WHERE clause:
 *   Postgres: coalesce(payload->'after'->>'visibility_class',
 *                      payload->'before'->>'visibility_class', 'private')
 *   SQLite:   coalesce(json_extract(payload,'$.after.visibility_class'),
 *                      json_extract(payload,'$.before.visibility_class'), 'private')
 * then AND with isBaseVisible's equivalent scope predicate.
 */
export function eventVisibilityClass(
  payload: Record<string, unknown> | null | undefined,
): MemoryVisibilityClass {
  const snapshot = (payload?.after ?? payload?.before) as Record<string, unknown> | undefined;
  const vc = snapshot?.visibility_class;
  if (
    vc === 'tenant' ||
    vc === 'workspace' ||
    vc === 'shared_collaboration' ||
    vc === 'private'
  ) {
    return vc;
  }
  return 'private';
}
