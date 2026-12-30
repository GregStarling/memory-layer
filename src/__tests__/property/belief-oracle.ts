/**
 * The rules of belief, computed the slow and obvious way: every rule is read off all rows at
 * once and nothing is kept between two questions. It shares no code with src/core/belief.
 */
import type { BeliefNode, BeliefRuling, BeliefSupport, Standing } from '../../contracts/belief.js';

export interface Rows {
  nodes: BeliefNode[];
  supports: BeliefSupport[];
  rulings: BeliefRuling[];
}

export interface Expected {
  standing: Standing;
  voices: number;
  voice: BeliefNode['voice'];
}

const LOWEST_FIRST = ['model', 'document', 'tool', 'person', 'operator'] as const;
const height = (voice: BeliefNode['voice']) => (voice === null ? -1 : LOWEST_FIRST.indexOf(voice));
const MODEL = 0;
const TOOL = 2;
const PERSON = 3;

/** Sorts as text in the order in which things were said. */
const pad = (value: number) => String(value).padStart(15, '0');
const whenSaid = (source: BeliefNode) =>
  source.ref_kind !== 'fact'
    ? [pad(source.said_at!), 'a', pad(source.ref_id), pad(source.start_offset + 1)].join()
    : [pad(source.said_at!), 'b', pad(Number(source.event_id)), 'said', pad(source.node_id)].join();
const whenRuled = (ruling: BeliefRuling) => [pad(ruling.ruled_at), 'b', pad(Number(ruling.event_id)), 'ruled'].join();

interface Voiced {
  role: string;
  who: string;
  origin: string;
  height: number;
  firm: boolean;
  when: string;
  carried: string | null;
  support: BeliefSupport;
}

export function expectedStandings({ nodes, supports, rulings }: Rows): Map<number, Expected> {
  const byId = new Map(nodes.map((node) => [node.node_id, node]));

  const undone = (ruling: BeliefRuling): boolean =>
    rulings.some((r) => r.act === 'restore' && r.refers_to === ruling.ruling_id && height(r.by_voice) >= height(ruling.by_voice) && !undone(r));
  const inForce = rulings.filter((ruling) => !undone(ruling));

  // R1: a withdrawn stretch supports nothing, however it is worded and whenever that was recorded.
  const places = (start: number | null, end: number | null) => (start === null || end === null || start < 0 ? null : Array.from({ length: end - start }, (_, i) => start + i));
  const withdrawn = (source: BeliefNode) =>
    inForce.some((r) => {
      if (r.act !== 'withdraw' || r.ref_kind !== source.ref_kind || r.ref_id !== source.ref_id) return false;
      if (r.node_id !== null && r.node_id !== source.node_id) return false;
      const [taken, held] = [places(r.start_offset, r.end_offset), places(source.start_offset, source.end_offset)];
      const touches = !taken || !held || taken.some((place) => held.includes(place));
      const before = source.ref_kind === 'turn' || whenSaid(source) < whenRuled(r);
      return touches && before && height(r.by_voice) >= height(source.voice);
    });

  const sameScope = (a: BeliefNode, b: { system_id: string; workspace_id: string; collaboration_id: string; scope_id: string }) =>
    a.system_id === b.system_id && a.workspace_id === b.workspace_id && a.collaboration_id === b.collaboration_id && a.scope_id === b.scope_id;
  const within = (node: BeliefNode, r: BeliefRuling) =>
    r.reach === 'tenant' || (r.reach === 'workspace' ? node.workspace_id === r.home_scope.workspace_id : sameScope(node, r.home_scope));

  const local = new Map(
    nodes.filter((node) => node.kind !== 'source').map((node) => {
      const own = supports.filter((support) => support.out_node === node.node_id);
      const inputs = (support: BeliefSupport) => support.inputs.map((id) => byId.get(id)!);
      const adopted = own.some((support) => inputs(support).some((input) => input.carried_state !== null));

      // R4: the same claim, or the same value in the same slot, within reach. R10: what 5.1.0 kept beside a retired row stays.
      const naming = inForce.filter((r) => {
        if (!['reject', 'refuse', 'close'].includes(r.act)) return false;
        if (r.node_id === node.node_id) return true;
        const same = (r.claim_key !== null && r.claim_key === node.claim_key) || (r.slot_key !== null && r.value_key !== null && r.slot_key === node.slot_key && r.value_key === node.value_key);
        return same && within(node, r) && !(adopted && r.by_principal === 'legacy:5.1.0');
      });

      // R5, R6: one voice for each origin, its latest word. Heard by callers of two voices it is weighed
      // twice and counted once. What nobody said in so many words is a conclusion.
      const said: Voiced[] = [];
      const conclusions: BeliefSupport[] = [];
      for (const support of own) {
        const sources = inputs(support).filter((input) => input.kind === 'source');
        const others = inputs(support).length - sources.length;
        const speakers = new Set(sources.map((source) => `${source.voice} ${source.origin}`));
        const speaks = node.kind === 'claim' && support.recipe === null && speakers.size === 1 && sources[0].origin !== null && (others === 0 || sources[0].carried_state !== null);
        if (support.role === 'for' && !speaks) conclusions.push(support);
        if ((support.role !== 'for' && support.role !== 'against') || !speaks || sources.some(withdrawn)) continue;
        const carried = sources[0].carried_state;
        said.push({
          role: support.role, who: [...speakers][0], origin: sources[0].origin!, height: height(sources[0].voice), carried, support,
          firm: carried === null ? sources.every((source) => source.stance === 'asserted') : carried === 'trusted',
          when: sources.map(whenSaid).sort().at(-1)!,
        });
      }
      const later = (a: Voiced, b: Voiced) => a.when > b.when || (a.when === b.when && a.role === 'against' && b.role === 'for');
      const latest = said.filter((word, i) => !said.some((other, j) => other.who === word.who && (later(other, word) || (!later(word, other) && j < i))));

      // R11: no ruling over what a higher voice had said. R3, R4: it covers what was said before it, until as high a voice says it again.
      const outranked = (r: BeliefRuling) => latest.some((word) => word.role === 'for' && word.height > height(r.by_voice) && (word.when < whenRuled(r) || word.carried !== null));
      const against = naming.filter((r) => !outranked(r));
      // R10: what 5.1.0 retired is archived, not denied. Any new statement brings it back.
      const ends = (word: Voiced, r: BeliefRuling) =>
        (word.height >= height(r.by_voice) || r.by_principal === 'legacy:5.1.0') && word.firm && word.origin !== 'legacy:5.1.0' && word.when > whenRuled(r);
      const binding = against.filter((r) => !latest.some((word) => word.role === 'for' && ends(word, r)));
      const rejected = binding.some((r) => r.act !== 'close');
      // R8: a claim that is only closed keeps what was said for it, as history. Once it is said again, that is past.
      const strikes = against.filter((r) => r.act !== 'close' || binding.length === 0 || rejected);
      const spoken = latest.filter((word) => !strikes.some((r) => word.when < whenRuled(r)));
      const words = spoken.filter((word) => word.role === 'for');

      // Disputed: a live denial that no support of its own weight has answered.
      const denials = spoken.filter((word) => word.role === 'against');
      const answered = (denial: Voiced) => words.some((word) => word.height > denial.height || (word.height === denial.height && word.when > denial.when));
      const open = denials.some((denial) => !answered(denial) && (words.length > 0 || denial.height > MODEL));
      const top = [...words].sort((a, b) => a.height - b.height || (a.when < b.when ? -1 : 1)).at(-1);
      const disputed = binding.length === 0 && (open || top?.carried === 'disputed');
      const closed = binding.length > 0 || (!open && top?.carried === 'superseded');
      const counted = [...words.map((word) => word.support), ...conclusions.filter((s) => !strikes.some((r) => Number(s.event_id) < Number(r.event_id)))];
      return [node.node_id, { node, words, rejected, disputed, closed, counted }] as const;
    }),
  );

  // R7: in one slot the value said last by an equal or higher voice is current. `level` is the best voice behind the node.
  const force = (word: Voiced) => (word.height === MODEL ? 0 : word.firm ? 1 + word.height : 1);
  const strongestFirst = (a: Voiced, b: Voiced) => force(b) - force(a) || (a.when < b.when ? 1 : a.when > b.when ? -1 : b.height - a.height);
  const valueOf = (node: BeliefNode) => node.value_key ?? node.claim_key;
  const isPast = (node: BeliefNode, level: number) => {
    if (local.get(node.node_id)!.closed) return true;
    if (node.slot_key === null) return false;
    const rivals = [...local.values()].filter((other) => other.node.slot_key === node.slot_key && sameScope(other.node, node));
    const [current] = rivals
      .filter((other) => !other.rejected && !other.disputed && !other.closed)
      .flatMap((other) => other.words.map((word) => ({ word, node: other.node })))
      .sort((a, b) => strongestFirst(a.word, b.word));
    if (!current || valueOf(current.node) === valueOf(node)) return false;
    const heard = [...local.get(node.node_id)!.words].sort(strongestFirst);
    // What a higher voice is behind does not give way to a lower one, unless it was said with less force.
    if (current.word.height < level && !heard.some((word) => word.height >= level && force(word) <= force(current.word))) return false;
    // R10: between two rows from before the upgrade 5.1.0 has decided.
    const [own] = heard;
    return !(current.word.carried !== null && own !== undefined && own.carried !== null);
  };
  // R2, R8: the least set in which each member has a support made of members, once for every voice.
  const lends = (id: number, reader: BeliefNode, members: Set<number>, least: number): boolean => {
    const node = byId.get(id)!;
    if (node.kind === 'source') return !withdrawn(node) && height(node.voice) >= least;
    const { rejected, disputed } = local.get(id)!;
    if (!members.has(id) || rejected) return false;
    return isPast(node, best.get(id) ?? least) ? reader.kind === 'part' : !disputed;
  };
  const best = new Map<number, number>();
  const carried = new Map<number, Set<number>>();
  // The highest voice first, so that the best one behind a node is known when it is asked for.
  for (let least = LOWEST_FIRST.length - 1; least >= 0; least -= 1) {
    const members = new Set<number>();
    for (let before = -1; before !== members.size; ) {
      before = members.size;
      for (const [id, { node, counted, rejected }] of local) {
        const holds = counted.filter((support) => support.inputs.length > 0 && support.inputs.every((input) => lends(input, node, members, least)));
        if (!rejected && holds.length > 0) members.add(id);
        if (least === 0) carried.set(id, new Set(holds.map((support) => support.support_id)));
      }
    }
    for (const id of members) if (!best.has(id)) best.set(id, least);
  }

  const expected = new Map<number, Expected>();
  for (const node of nodes) {
    if (node.kind === 'source') {
      expected.set(node.node_id, { standing: withdrawn(node) ? 'rejected' : 'provisional', voices: 0, voice: node.voice });
      continue;
    }
    const { rejected, disputed, words } = local.get(node.node_id)!;
    const live = words.filter((word) => carried.get(node.node_id)!.has(word.support.support_id));
    const reached = best.get(node.node_id);
    const tools = live.filter((word) => word.firm && word.height === TOOL).length;
    const standing = (): Standing => {
      if (rejected) return 'rejected';
      // What its own speaker denies has no voice left, and still gives way to the next value.
      if ((reached !== undefined || disputed) && isPast(node, reached ?? -1)) return 'superseded';
      if (disputed) return 'disputed';
      if (reached === undefined) return 'rejected';
      if (live.some((word) => word.firm && word.height >= PERSON) || tools >= 2) return 'trusted';
      return reached > MODEL ? 'provisional' : 'candidate';
    };
    expected.set(node.node_id, {
      standing: standing(),
      voices: new Set(live.filter((word) => word.height > MODEL).map((word) => word.origin)).size,
      voice: reached === undefined ? null : LOWEST_FIRST[reached],
    });
  }
  return expected;
}
