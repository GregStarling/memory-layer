import type { BeliefRuling } from '../contracts/belief.js';
import { matchesScopeLevel, type MemoryScope } from '../contracts/identity.js';
import { DEFAULT_MAINTENANCE_POLICY } from '../contracts/policy.js';
import { turnsBehind } from '../adapters/shared/index.js';
import { allInForce, LEGACY } from './belief/stand.js';
import type { ContextStore } from './context-store.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { slotOf, type NormalizedExtractedFact } from './extractor.js';
import { isOver } from './knowledge-lifecycle.js';

/**
 * The rulings on these keys that hold here and that nobody has undone. Not those that stand for
 * what 5.1.0 retired: nobody noted whether it was wrong, so it may be learned again.
 */
export async function rulingsOn(
  store: Partial<Pick<ContextStore, 'findRulings'>>,
  scope: MemoryScope,
  keys: Iterable<string>,
): Promise<BeliefRuling[]> {
  const asked = [...new Set(keys)];
  if (asked.length === 0 || !store.findRulings) return [];
  return holdingFor(scope, await store.findRulings(scope, asked));
}

/** Those of all rulings on the same things that hold in a scope. */
export const holdingFor = (scope: MemoryScope, all: BeliefRuling[]): BeliefRuling[] =>
  allInForce(all).filter(
    (ruling) =>
      ruling.by_principal !== LEGACY.id &&
      matchesScopeLevel(scope, ruling.home_scope, ruling.reach),
  );

export type Withdrawal = Pick<
  BeliefRuling,
  'act' | 'ref_kind' | 'ref_id' | 'start_offset' | 'end_offset' | 'ruled_at'
>;

/**
 * The turns behind facts that 5.1.0 retired. It never showed an archived turn again, so its caller
 * may count on that. Only a fact that had outlived its time was put away by maintenance for sure.
 */
export async function retiredUnexplained(
  store: Pick<ContextStore, 'findRetiredWithoutReason'>,
  scope: MemoryScope,
  turnIds: number[],
): Promise<Withdrawal[]> {
  if (turnIds.length === 0 || !store.findRetiredWithoutReason) return [];
  const facts = await store.findRetiredWithoutReason(scope, turnIds);
  const outlived = (fact: KnowledgeMemory): boolean =>
    isOver(fact, DEFAULT_MAINTENANCE_POLICY, fact.retired_at!);
  return facts
    .filter((fact) => !outlived(fact))
    .flatMap((fact) =>
      turnsBehind(fact).map((id) => ({
        act: 'withdraw' as const,
        ref_kind: 'turn' as const,
        ref_id: id,
        start_offset: null,
        end_offset: null,
        ruled_at: fact.retired_at!,
      })),
    );
}

/** Where in a turn something stands. Without a start it is the whole turn. */
export interface Stretch {
  turnId: number;
  start?: number | null;
  end?: number | null;
}

/** The ruling that took these words back. */
export const withdrawalOf = (
  { turnId, start = null, end = null }: Stretch,
  rulings: Withdrawal[],
): Withdrawal | undefined =>
  rulings.find(({ act, ref_kind, ref_id, start_offset: from, end_offset: to }) => {
    if (act !== 'withdraw' || ref_kind !== 'turn' || ref_id !== turnId) return false;
    const isWhole = start === null || end === null || from === null || to === null || from < 0;
    return isWhole || (from < end && start < to);
  });

/** "The session store of Borealis" and "Borealis ... as its session store" part the same words differently. */
function slotsOf({ slotKey, subject, attribute }: NormalizedExtractedFact): (string | null)[] {
  if (!subject || !attribute) return [slotKey];
  const words = `${subject} ${attribute}`.split(' ');
  const parted = words.slice(1).map((_, i) => {
    const [about, asked] = [words.slice(0, i + 1), words.slice(i + 1)];
    return slotOf({ subject: about.join(' '), attribute: asked.join(' ') });
  });
  return [slotKey, slotOf({ subject, attribute }), ...parted];
}

/** Under which the rulings on a claim are found, whatever words it is made in. */
export const claimKeys = (claim: NormalizedExtractedFact): string[] => [
  claim.normalizedFact,
  ...slotsOf(claim).filter((slot) => slot !== null),
];

/** Whether a ruling says that a claim does not hold, whatever words it is made in. */
export const denies = (
  { act, claim_key, slot_key, value_key }: BeliefRuling,
  claim: NormalizedExtractedFact,
): boolean =>
  (act === 'reject' || act === 'refuse' || act === 'close') &&
  (claim_key === claim.normalizedFact ||
    (!claim.isNegated &&
      value_key !== null &&
      value_key === claim.value &&
      slotsOf(claim).includes(slot_key)));
