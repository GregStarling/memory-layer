import type { MemoryScope } from '../contracts/identity.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { UniqueConstraintError } from '../contracts/storage.js';
import type {
  Association,
  AssociationTargetKind,
  AssociationType,
  KnowledgeMemory,
  NewAssociation,
} from '../contracts/types.js';

export interface AssociationNode {
  kind: AssociationTargetKind;
  id: number;
}

export interface AssociationGraph {
  nodes: AssociationNode[];
  edges: Association[];
}

export interface TraversalOptions {
  maxDepth?: number;
  maxNodes?: number;
}

export async function traverseAssociations(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  startKind: AssociationTargetKind,
  startId: number,
  options: TraversalOptions = {},
): Promise<AssociationGraph> {
  if (!Number.isInteger(startId) || startId <= 0) {
    throw new Error(
      `traverseAssociations: startId must be a positive integer, got ${startId}`,
    );
  }
  const maxDepth = normalizeTraversalBound(options.maxDepth, 2, 'maxDepth');
  const maxNodes = normalizeTraversalBound(options.maxNodes, 20, 'maxNodes');

  const nodes: AssociationNode[] = [];
  const edges = new Map<number, Association>();
  const reached = new Set<string>();
  const queue: Array<AssociationNode & { depth: number }> = [];
  /** Whether there is a place for the node, or it has one already. */
  const reach = (
    kind: AssociationTargetKind,
    id: number,
    depth: number,
  ): boolean => {
    const key = `${kind}:${id}`;
    if (reached.has(key)) return true;
    if (nodes.length >= maxNodes) return false;
    reached.add(key);
    nodes.push({ kind, id });
    queue.push({ kind, id, depth });
    return true;
  };

  reach(startKind, startId, 0);
  for (const { kind, id, depth } of queue) {
    if (nodes.length >= maxNodes) break;
    if (depth >= maxDepth) continue;
    const [from, to] = await Promise.all([
      adapter.getAssociationsFrom(kind, id, scope),
      adapter.getAssociationsTo(kind, id, scope),
    ]);
    for (const edge of [...from, ...to]) {
      const isSource = edge.source_kind === kind && edge.source_id === id;
      const isKept = isSource
        ? reach(edge.target_kind, edge.target_id, depth + 1)
        : reach(edge.source_kind, edge.source_id, depth + 1);
      if (isKept) edges.set(edge.id, edge);
    }
  }

  return { nodes, edges: [...edges.values()] };
}

function normalizeTraversalBound(
  value: number | undefined,
  defaultValue: number,
  name: string,
): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `traverseAssociations: ${name} must be a non-negative integer, got ${value}`,
    );
  }
  return value;
}

const tokenize = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g));

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function detectRelationType(
  source: KnowledgeMemory,
  target: KnowledgeMemory,
  similarity: number,
): AssociationType | null {
  const sameSlot =
    Boolean(source.slot_key) && source.slot_key === target.slot_key;
  const samePolarity = source.is_negated === target.is_negated;

  // Contradiction: same slot key with either negation mismatch OR
  // divergent fact text (different values asserted for the same slot).
  // Slot facts are assertions like "deploy:region = us-east-1" vs
  // "deploy:region = eu-west-1" — they must not be collapsed into supports.
  if (sameSlot && (!samePolarity || similarity < 0.9)) return 'contradicts';
  // The newer of two that say the same of one slot.
  if (sameSlot && target.created_at > source.created_at) return 'supersedes';
  if (similarity >= 0.4 && samePolarity) return 'supports';
  return similarity >= 0.25 ? 'related_to' : null;
}

/** Links two facts. Null if they are linked so already. */
export async function linkKnowledge(
  adapter: AsyncStorageAdapter,
  source: MemoryScope & Pick<KnowledgeMemory, 'id'>,
  targetId: number,
  type: AssociationType,
  about: Pick<NewAssociation, 'confidence' | 'provenance'>,
): Promise<Association | null> {
  const { tenant_id, system_id, workspace_id, collaboration_id, scope_id } =
    source;
  try {
    return await adapter.insertAssociation({
      ...{ tenant_id, system_id, workspace_id, collaboration_id, scope_id },
      source_kind: 'knowledge',
      source_id: source.id,
      target_kind: 'knowledge',
      target_id: targetId,
      association_type: type,
      auto_generated: true,
      ...about,
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) return null;
    throw error;
  }
}

export async function autoDetectAssociations(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  newKnowledge: KnowledgeMemory,
  existingKnowledge: KnowledgeMemory[],
): Promise<Association[]> {
  const created: Association[] = [];
  const newTokens = tokenize(newKnowledge.fact);

  for (const existing of existingKnowledge) {
    if (existing.id === newKnowledge.id) continue;

    const similarity = jaccardSimilarity(newTokens, tokenize(existing.fact));
    const relationType = detectRelationType(existing, newKnowledge, similarity);

    if (!relationType) continue;

    // For supersedes, new knowledge is the source (it supersedes the old)
    const sourceId =
      relationType === 'supersedes' ? newKnowledge.id : existing.id;
    const targetId =
      relationType === 'supersedes' ? existing.id : newKnowledge.id;

    const association = await linkKnowledge(
      adapter,
      { ...newKnowledge, id: sourceId },
      targetId,
      relationType,
      { confidence: similarity, provenance: 'inferred' },
    );
    if (association) created.push(association);
  }

  return created;
}

/**
 * Detect whether an adapter error represents a duplicate-edge unique
 * constraint violation.
 *
 * All bundled adapters throw the structured `UniqueConstraintError` class.
 * The code/message fallbacks below exist only for defence-in-depth against
 * third-party or older adapter implementations that have not adopted the
 * typed error yet.
 */
function isUniqueConstraintError(err: unknown): boolean {
  if (err instanceof UniqueConstraintError) return true;
  if (!err || typeof err !== 'object') return false;
  const { kind, code, message } = err as {
    code?: string;
    message?: unknown;
    kind?: string;
  };
  return (
    kind === 'UniqueConstraintError' ||
    // Postgres: unique_violation
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    /Association already exists|unique constraint/i.test(String(message))
  );
}
