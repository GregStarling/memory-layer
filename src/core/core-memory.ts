import type { MemoryScope } from '../contracts/identity.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { ValidationError } from '../contracts/errors.js';
import type { KnowledgeClass, KnowledgeMemory, Playbook, WorkItem } from '../contracts/types.js';
import type { CoreMemoryBundle, CoreMemoryOptions } from '../contracts/core-memory.js';
import { readable } from './readable.js';
import { estimateTokens } from './tokens.js';

const cost = (item: KnowledgeMemory | WorkItem) =>
  estimateTokens('fact' in item ? item.fact : item.title + (item.detail ?? ''));

/**
 * Build a token-budgeted core memory bundle from existing storage.
 *
 * Deterministic ordering: identity → constraints → norms → work → playbook.
 * Overflow strategy controls trimming behavior:
 * - 'truncate' (default): trims all sections including constraints/identity as last resort.
 * - 'prioritize': trims playbook → work → norms only; preserves identity and constraints.
 * - 'error': trims like 'truncate' but throws if budget is still exceeded.
 */
export async function getCoreMemory(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  options: CoreMemoryOptions = {},
): Promise<CoreMemoryBundle> {
  const tokenBudget = options.tokenBudget ?? 1500;
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    throw new ValidationError("Memory validation: 'tokenBudget' must be a positive finite number");
  }

  // Fetch all active knowledge for this scope
  const allKnowledge = await adapter.getActiveKnowledgeMemory(scope);

  // Filter to trusted knowledge only
  const trusted = allKnowledge.filter((km) => km.knowledge_state === 'trusted');

  // Sort by trust_score descending, then id ascending for deterministic tie-breaking
  const deterministic = (a: KnowledgeMemory, b: KnowledgeMemory) =>
    b.trust_score - a.trust_score || a.id - b.id;
  const wanted = options.includeClasses;
  const sectionOf = (holds: (held: KnowledgeClass) => boolean): KnowledgeMemory[] =>
    trusted
      .filter(
        ({ knowledge_class: held }) => holds(held) && (!wanted?.length || wanted.includes(held)),
      )
      .sort(deterministic);
  const isRule = (held: KnowledgeClass) => held === 'constraint' || held === 'anti_pattern';

  const identity = sectionOf((held) => held === 'identity');
  const constraints = sectionOf(isRule);
  const norms = sectionOf((held) => held !== 'identity' && held !== 'procedure' && !isRule(held));

  const reads = readable(adapter);
  // Work items (sorted by id for deterministic ordering across adapters)
  const workItems = (await reads.getActiveWorkItems(scope)).sort((a, b) => a.id - b.id);
  // Only include active playbooks (not drafts), sorted deterministically
  const [best = null] = (await reads.getActivePlaybooks(scope))
    .filter((p) => p.status === 'active')
    .sort((a, b) => b.revision_count - a.revision_count || a.id - b.id);
  let topPlaybook: Playbook | null = best;

  // Dropping a suffix must not rescan everything that still fits after each removal.
  const playbookCost = best ? estimateTokens(best.title + best.description + best.instructions) : 0;
  let tokenEstimate = playbookCost;
  for (const section of [identity, constraints, norms, workItems])
    for (const item of section) tokenEstimate += cost(item);

  if (tokenEstimate > tokenBudget) {
    topPlaybook = null;
    tokenEstimate -= playbookCost;
  }
  const trim = (items: (WorkItem | KnowledgeMemory)[]) => {
    while (items.length && tokenEstimate > tokenBudget) tokenEstimate -= cost(items.pop()!);
  };
  trim(workItems);
  trim(norms);
  if (options.overflowStrategy !== 'prioritize') {
    trim(constraints);
    trim(identity);
  }
  if (options.overflowStrategy === 'error' && tokenEstimate > tokenBudget) {
    throw new Error(`Core memory exceeds token budget: ${tokenEstimate} > ${tokenBudget}`);
  }

  return {
    identity,
    constraints,
    norms,
    workItems,
    topPlaybook,
    tokenEstimate,
    generatedAt: Math.floor(Date.now() / 1000),
  };
}
