import type { Copy, BeliefRuling, Principal, Reach, Ref } from '../../contracts/belief.js';
import {
  ProposalOnlyError,
  ResourceNotFoundError,
  ValidationError,
} from '../../contracts/errors.js';
import { aboutNode, addRuling, madeAt, notFound, refKey, type Draft } from './commit.js';
import { ask, type Program } from './program.js';
import { refOf } from './report.js';
import { overlaps, PERSON, rank } from './stand.js';

// Before a turn has been read for facts it has no source nodes. Its role still counts.
export function protectedCopy({ role, kind }: Pick<Copy, 'role' | 'kind'>, by: Principal) {
  const voice = role === 'system' ? 'operator' : role === 'assistant' ? 'model' : 'person';
  return kind === 'turn' && rank(voice) > rank(by.voice);
}

export interface RulingInput {
  /**
   * `withdraw` takes back words. The others name a fact or a line, and with it what else says
   * the same within reach.
   */
  act: 'withdraw' | 'reject' | 'refuse' | 'close';
  target: Ref;
  reason: string;
  reach?: Reach;
  /** The claim that takes its place, as a node. */
  replacement?: number;
  /** Makes it a proposal, whatever the voices: the principal may not rule here. */
  proposed?: boolean;
}

/**
 * Adds a ruling, or a proposal when the claim has a higher voice behind it than the principal's.
 * The caller answers for it that the principal may read the target, and says whether it may rule there.
 */
export function* decide(draft: Draft, by: Principal, input: RulingInput): Program<BeliefRuling> {
  const { act, target, reason, reach = 'scope', replacement = null, proposed = false } = input;
  const { graph, scope: home_scope } = draft;
  const { start = null, end = null } = target;
  const found = yield* graph.find('ref', [refKey(target)]);
  const words = found.filter((node) => node.kind === 'source' && overlaps(node, start, end));
  const node = yield* madeAt(graph, target);
  if (act !== 'withdraw' && !node) throw notFound(target);
  if (node) yield* graph.prepare([node.node_id]);
  const weight =
    act === 'withdraw'
      ? Math.max(0, ...words.map(({ voice }) => rank(voice)))
      : graph.weight(node!.node_id);
  const about =
    act === 'withdraw'
      ? { ref_kind: target.kind, ref_id: target.id, start_offset: start, end_offset: end, home_scope }
      : aboutNode(node!, draft.scope);
  let allowed = !proposed && weight <= rank(by.voice);
  if (allowed && target.kind === 'turn' && by.voice !== 'operator') {
    const [turn] = yield* ask({ op: 'copies', kind: 'turn', ids: [target.id] });
    if (turn && protectedCopy(turn, by)) allowed = false;
  }
  return addRuling(draft, by, {
    ...about,
    act: allowed ? act : 'propose',
    proposes: allowed ? null : act,
    reason,
    reach,
    replacement,
  });
}

export const noRuling = (id: number) =>
  new ResourceNotFoundError(`Belief: there is no ruling ${id}`);

export function* rulingBy(id: number): Program<BeliefRuling> {
  const [ruling] = yield* ask({ op: 'rulings', keys: [`ruling:${id}`] });
  if (!ruling) throw noRuling(id);
  return ruling;
}

/** Adds a ruling that undoes an earlier one, or proposes it to whoever outranks the principal. */
export function* undo(
  draft: Draft,
  by: Principal,
  id: number,
  reason: string,
  proposed = false,
): Program<BeliefRuling> {
  const undone = yield* rulingBy(id);
  const allowed = !proposed && rank(by.voice) >= rank(undone.by_voice);
  return addRuling(draft, by, {
    ...undone,
    act: allowed ? 'restore' : 'propose',
    proposes: allowed ? null : 'restore',
    reason,
    ruled_at: draft.now,
    refers_to: id,
  });
}

/** Adds the ruling that was proposed, as the person or operator who confirms it. */
export function* approve(
  draft: Draft,
  by: Principal,
  id: number,
  reason: string,
): Program<BeliefRuling> {
  const proposal = yield* rulingBy(id);
  const { proposes, reach, replacement } = proposal;
  if (proposes === null) throw new ValidationError(`Belief: ruling ${id} is not a proposal`);
  if (rank(by.voice) < PERSON)
    throw new ProposalOnlyError('Belief: only a person or an operator confirms');
  const ruling =
    proposes === 'restore'
      ? yield* undo(draft, by, proposal.refers_to!, reason)
      : yield* decide(draft, by, {
          act: proposes as RulingInput['act'],
          target: refOf(proposal),
          reason,
          reach,
          ...(replacement !== null && { replacement }),
        });
  if (ruling.act === 'propose')
    throw new ProposalOnlyError('Belief: a higher voice stands behind this claim');
  addRuling(draft, by, {
    ...proposal,
    act: 'confirm',
    proposes: null,
    reason,
    ruled_at: draft.now,
    refers_to: id,
  });
  return ruling;
}

/** Every ruling of the tenant. There are far fewer than facts. */
export function* rulingsUpTo(last: number): Program<BeliefRuling[]> {
  const all: BeliefRuling[] = [];
  for (let first = 1; first <= last; first += 1_000) {
    const keys = Array.from({ length: 1_000 }, (_, i) => `ruling:${first + i}`);
    all.push(...(yield* ask({ op: 'rulings', keys })));
  }
  return all;
}
