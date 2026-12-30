/** Where each kind of thing keeps its words. */
import type { Copy, Written } from '../../contracts/belief.js';
import type { Association } from '../../contracts/types.js';
import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';

/**
 * The table and its columns with words. A place in the words of a thing is one in these columns,
 * joined by line breaks, so the first one counts from its own start.
 */
export const CARRIERS = {
  fact: { table: 'knowledge_memory', columns: ['fact'] },
  turn: { table: 'turns', columns: ['content'] },
  summary: { table: 'working_memory', columns: ['summary'] },
  playbook: {
    table: 'playbooks',
    columns: ['instructions', 'title', 'description'],
  },
  work_item: { table: 'work_items', columns: ['detail', 'title'] },
  handoff: { table: 'handoff_records', columns: ['summary'] },
} as const satisfies Record<Written, { table: string; columns: string[] }>;
export const KINDS = Object.keys(CARRIERS) as Written[];

export const textsOf = (kind: Written, row: object): string[] =>
  CARRIERS[kind].columns.map((column) => (row as Record<string, string | null>)[column] ?? '');
export const wordsOf = (kind: Written, row: object): string => textsOf(kind, row).join('\n');

/** What a store needs to know of a row besides its words. */
export type CarrierRow = MemoryScope &
  Pick<Copy, 'id' | 'created_at'> &
  Partial<Pick<Copy, 'visibility_class' | 'role'>>;

/** A row as a belief program gets it. */
export const copyOf = (kind: Copy['kind'], row: CarrierRow, text: string): Copy => ({
  ...normalizeScope(row),
  kind,
  id: Number(row.id),
  visibility_class: row.visibility_class ?? 'private',
  role: row.role ?? null,
  created_at: Number(row.created_at),
  text,
});

type LinkRow = CarrierRow &
  Pick<Association, 'source_kind' | 'source_id' | 'target_kind' | 'target_id'>;

/** A link as a belief program gets it. */
export function linkOf(row: LinkRow): Copy {
  const { source_kind: from, source_id: source, target_kind: to, target_id: target } = row;
  const facts = [
    ...(from === 'knowledge' ? [source] : []),
    ...(to === 'knowledge' ? [target] : []),
  ];
  return { ...copyOf('association', row, ''), facts: facts.map(Number) };
}
