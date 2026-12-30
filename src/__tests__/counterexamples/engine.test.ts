import { describe, expect, it } from 'vitest';
import type { BeliefReceipt, BeliefRuling, Principal, Ref, StoreReply, StoreRequest } from '../../contracts/belief.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import * as adopt from '../../core/belief/adopt.js';
import * as admit from '../../core/belief/admit.js';
import * as commit from '../../core/belief/commit.js';
import * as graph from '../../core/belief/graph.js';
import * as mapStore from '../../core/belief/map-store.js';
import { runAsync } from '../../core/belief/program.js';
import * as rule from '../../core/belief/rule.js';
import { START, World } from '../property/belief-histories.js';

const engine = { ...adopt, ...admit, ...commit, ...graph, ...mapStore, ...rule };
const ann: Principal = { id: 'ann', voice: 'person' };
const bob: Principal = { id: 'bob', voice: 'person' };
const operator: Principal = { id: 'operator', voice: 'operator' };
const model: Principal = { id: 'assistant', voice: 'model' };
const ci: Principal = { id: 'ci', voice: 'tool' };
const linter: Principal = { id: 'linter', voice: 'tool' };

const [MYSQL, POSTGRES, MYSQL_REWORDED, , , SMALL_TEAM, NO_REVIEW, WEEKLY] = [0, 1, 2, 3, 4, 5, 6, 7];

/** Turns by the speakers with these numbers, one second apart: 0 is ann, 1 bob, 5 the assistant. */
const world = (...speakers: number[]) => new World(engine, speakers.map((who, at) => ({ who, at: at - speakers.length })));
const later = (at: World) => (at.now += 10);

describe('cases that broke the prototypes', () => {
  it('V1: a rejected claim stays rejected when a derivation from another source lands on it', () => {
    const w = world();
    w.teach(ann, SMALL_TEAM);
    w.teach(ann, WEEKLY);
    w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!]);
    w.rule(ann, 'reject', w.ref(NO_REVIEW)!);
    later(w);
    w.derive(NO_REVIEW, [w.ref(WEEKLY)!]);
    expect(w.standing(NO_REVIEW)).toBe('rejected');
  });

  it('V2: a rejected claim stays rejected after an unrelated correction', () => {
    const w = world();
    w.teach(ann, SMALL_TEAM);
    w.teach(bob, WEEKLY);
    w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!, w.ref(WEEKLY)!]);
    w.derive(NO_REVIEW, [w.ref(WEEKLY)!]);
    w.rule(ann, 'reject', w.ref(NO_REVIEW)!);
    w.rule(ann, 'reject', w.ref(SMALL_TEAM)!);
    expect(w.standing(NO_REVIEW)).toBe('rejected');
  });

  it('V3: a conclusion from a value that is no longer current falls, and returns with the value', () => {
    const w = world();
    w.teach(ann, MYSQL);
    w.derive(WEEKLY, [w.ref(MYSQL)!]);
    expect(w.standing(WEEKLY)).toBe('provisional');
    later(w);
    w.teach(ann, POSTGRES);
    expect([w.standing(MYSQL), w.standing(WEEKLY)]).toEqual(['superseded', 'rejected']);
    w.rule(ann, 'reject', w.ref(POSTGRES)!);
    expect([w.standing(MYSQL), w.standing(WEEKLY)]).toEqual(['trusted', 'provisional']);
  });

  it('K1: words heard from a second withdrawn sentence do not revive a claim known from the first', () => {
    const w = world(0, 0);
    w.say(0, SMALL_TEAM);
    w.say(1, WEEKLY);
    w.rule(ann, 'withdraw', w.stretch(0, 0));
    w.say(0, NO_REVIEW);
    expect(w.standing(NO_REVIEW)).toBe('rejected');
    w.rule(ann, 'withdraw', w.stretch(1, 0));
    expect(w.say(1, NO_REVIEW).outcome).toBe('withheld');
    expect(w.standing(NO_REVIEW)).toBe('rejected');
  });

  it('K2: a rejected conclusion stays rejected when somebody only restates its premise', () => {
    const w = world();
    w.teach(ann, SMALL_TEAM);
    w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!]);
    w.rule(ann, 'reject', w.ref(NO_REVIEW)!);
    later(w);
    w.teach(bob, SMALL_TEAM);
    expect([w.standing(SMALL_TEAM), w.standing(NO_REVIEW)]).toEqual(['trusted', 'rejected']);
  });

  it('I1: a conclusion with two derivations survives the correction of one premise', () => {
    const w = world();
    w.teach(ann, SMALL_TEAM);
    w.teach(ann, WEEKLY);
    w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!]);
    w.derive(NO_REVIEW, [w.ref(WEEKLY)!]);
    w.rule(ann, 'reject', w.ref(SMALL_TEAM)!);
    expect(w.standing(NO_REVIEW)).toBe('provisional');
    w.rule(ann, 'reject', w.ref(WEEKLY)!);
    expect(w.standing(NO_REVIEW)).toBe('rejected');
  });

  it('T2: a withdrawn sentence read again in other words supports nothing, and its other half stands', () => {
    const w = world(0);
    w.say(0, MYSQL);
    w.say(0, WEEKLY, { piece: 1 });
    w.rule(ann, 'withdraw', w.stretch(0, 0));
    expect(w.say(0, MYSQL_REWORDED, { piece: 2 }).outcome).toBe('withheld');
    expect([w.standing(MYSQL), w.standing(MYSQL_REWORDED), w.standing(WEEKLY)]).toEqual(['rejected', 'rejected', 'trusted']);
  });

  it('T4: two corrections at once leave nothing standing on the sources they withdrew', async () => {
    const w = world(0, 1);
    w.say(0, WEEKLY);
    w.say(1, WEEKLY);
    // As in a database: the head is locked by the first request and free again after the commit.
    let free = Promise.resolve();
    const connection = () => {
      let release = () => {};
      return async (request: StoreRequest): Promise<StoreReply> => {
        if (request.op === 'head') {
          const before = free;
          free = new Promise((done) => (release = done));
          await before;
        }
        await Promise.resolve();
        const reply = w.map.answer(request);
        if (request.op === 'commit') release();
        return reply;
      };
    };
    const withdraw = function* (turn: number) {
      const draft = yield* commit.open(w.row(0), w.now);
      yield* rule.decide(draft, ann, { act: 'withdraw', target: w.stretch(turn, 0), reason: 'wrong' });
      return yield* commit.commit(draft);
    };
    await Promise.all([runAsync(withdraw(0), connection()), runAsync(withdraw(1), connection())]);
    expect(w.standing(WEEKLY)).toBe('rejected');
    expect(w.rebuild()).toEqual([]);
  });
});

describe('true again', () => {
  /** A said by ann, corrected by her to B. */
  const corrected = () => {
    const w = world(0);
    w.say(0, MYSQL);
    const first = w.ref(MYSQL)!;
    later(w);
    w.run((function* () {
      const draft = yield* commit.open(w.row(0), w.now);
      yield* rule.decide(draft, ann, { act: 'withdraw', target: w.stretch(0, 0), reason: 'wrong' });
      yield* rule.decide(draft, ann, { act: 'reject', target: first, reason: 'wrong' });
      yield* admit.say(draft, { principal: ann, statement: { ref: null, origin: 'ann', voice: 'person', occasion: null, stance: 'asserted', saidAt: null }, claim: w.row(POSTGRES), role: 'for' });
      return yield* commit.commit(draft);
    })());
    expect([w.standing(MYSQL), w.standing(POSTGRES)]).toEqual(['rejected', 'trusted']);
    return { w, first };
  };

  it('a person who says the old value again makes it current, in a new row that names the ruling', () => {
    const { w, first } = corrected();
    const again = w.teach(ann, MYSQL);
    expect(again).toMatchObject({ outcome: 'created', ruling: 2, row: { knowledge_state: 'trusted', retired_at: null } });
    expect(again.row!.id).not.toBe(first.id);
    expect([w.standing(MYSQL), w.standing(POSTGRES)]).toEqual(['trusted', 'superseded']);
    expect(w.facts.get(first.id)).toMatchObject({ knowledge_state: 'disputed', retired_reason: 'wrong' });
    expect(w.facts.get(w.ref(POSTGRES)!.id)).toMatchObject({ knowledge_state: 'superseded', superseded_by_id: again.row!.id, retired_at: null });
  });

  it('a model that repeats the old value changes nothing', () => {
    const { w } = corrected();
    later(w);
    expect(w.teach(model, MYSQL)).toMatchObject({ outcome: 'withheld', ruling: 2 });
    expect([w.standing(MYSQL), w.standing(POSTGRES)]).toEqual(['rejected', 'trusted']);
  });

  it('without any ruling the value said last is current, whatever was read last', () => {
    const w = world(0, 0, 0, 5);
    w.say(2, MYSQL);
    w.say(0, MYSQL);
    expect(w.say(1, POSTGRES).conflicts).toEqual([w.ref(MYSQL)!.id]);
    w.say(3, POSTGRES);
    expect([w.standing(MYSQL), w.standing(POSTGRES)]).toEqual(['trusted', 'superseded']);
  });
});

describe('what is heard', () => {
  const read = (w: World, reader: Principal, claim: number, turn = 0) => w.say(turn, claim, { reader });

  it('a model that names a sentence somebody else has read is still only a model', () => {
    const w = world(0);
    read(w, operator, WEEKLY);
    expect(read(w, model, NO_REVIEW).row).toMatchObject({ knowledge_state: 'candidate', evidence_count: 0 });
  });

  it('a sentence that a model read first keeps the voice of its speaker for the next reader', () => {
    const w = world(0);
    expect(read(w, model, WEEKLY).row!.knowledge_state).toBe('candidate');
    expect(read(w, operator, WEEKLY)).toMatchObject({ outcome: 'supported', row: { id: 1, knowledge_state: 'trusted', evidence_count: 1 } });
  });

  it('one sentence read by a tool and by a person is one voice, and two read by one tool are not two tools', () => {
    const w = world(0, 1);
    read(w, ci, WEEKLY);
    expect(read(w, operator, WEEKLY).row).toMatchObject({ knowledge_state: 'trusted', evidence_count: 1 });
    read(w, ci, NO_REVIEW, 0);
    expect(read(w, ci, NO_REVIEW, 1).row!.knowledge_state).toBe('provisional');
  });

  it.each([0, 1])('the last word counts when they are %i seconds apart', (gap) => {
    const taught = (...said: Parameters<World['teach']>[]) => {
      const w = world();
      for (const one of said) {
        w.now += gap;
        w.teach(...one);
      }
      return w;
    };
    const values = taught([ann, MYSQL], [ann, POSTGRES], [ann, MYSQL]);
    expect([values.standing(MYSQL), values.standing(POSTGRES), values.facts.size]).toEqual(['trusted', 'superseded', 2]);
    const between = taught([ann, MYSQL], [bob, POSTGRES], [ann, MYSQL]);
    expect([between.standing(MYSQL), between.standing(POSTGRES)]).toEqual(['trusted', 'superseded']);
    expect(taught([ann, WEEKLY], [ann, WEEKLY, { role: 'against' }], [ann, WEEKLY]).standing(WEEKLY)).toBe('trusted');
    expect(taught([ann, WEEKLY], [ann, WEEKLY], [ann, WEEKLY, { role: 'against' }]).standing(WEEKLY)).toBe('disputed');
  });

  it('what was recorded before is the same saying when it is read again', () => {
    const w = world();
    w.teach(ann, MYSQL, { ago: 5 });
    w.teach(ann, POSTGRES, { ago: 3 });
    const rows = () => JSON.stringify([w.nodes(), [...w.map.supports.values()], [...w.facts.values()]]);
    const before = rows();
    w.teach(ann, MYSQL, { ago: 5 });
    expect(rows()).toBe(before);
  });

  it('of two values taught in one commit the later is current', () => {
    const w = world();
    const words = { ref: null, origin: 'ann', voice: 'person', occasion: null, stance: 'asserted', saidAt: null } as const;
    w.run((function* () {
      const draft = yield* commit.open(w.row(0), w.now);
      for (const claim of [MYSQL, POSTGRES]) yield* admit.say(draft, { principal: ann, statement: words, claim: w.row(claim), role: 'for' });
      return yield* commit.commit(draft);
    })());
    expect([w.standing(MYSQL), w.standing(POSTGRES)]).toEqual(['superseded', 'trusted']);
    expect(w.rebuild()).toEqual([]);
  });
});

describe('several rows for one claim', () => {
  const states = (w: World) => [...w.facts.values()].map((row) => (row.retired_at === null ? row.knowledge_state : 'out'));

  it('a denial reaches every row, and so does its answer', () => {
    const w = world();
    w.adopt([{ claim: WEEKLY, state: 'trusted' }, { claim: WEEKLY, state: 'trusted' }]);
    later(w);
    w.teach(ann, WEEKLY, { role: 'against' });
    expect(states(w)).toEqual(['disputed', 'disputed']);
    w.teach(ann, WEEKLY);
    expect(states(w)).toEqual(['trusted', 'trusted']);
  });

  it('words go to the row that is held, not to a later one that was retired', () => {
    const w = world();
    w.adopt([{ claim: WEEKLY, state: 'provisional' }, { claim: WEEKLY, state: 'trusted', retired: true }]);
    later(w);
    expect(w.teach(ci, WEEKLY)).toMatchObject({ outcome: 'supported', row: { id: 1 } });
    expect(w.teach(ann, WEEKLY)).toMatchObject({ outcome: 'supported', row: { id: 1, knowledge_state: 'trusted' } });
    expect(w.teach(ann, WEEKLY, { role: 'against' })).toMatchObject({ outcome: 'opposed', row: { id: 1 } });
    expect(states(w)).toEqual(['disputed', 'out']);
  });

  it('a row that a restore brings back knows what was denied since', () => {
    const denied = (restoreFirst: boolean) => {
      const w = world();
      w.teach(ann, WEEKLY);
      const { ruling } = w.rule(ann, 'reject', w.ref(WEEKLY)!);
      later(w);
      w.teach(ann, WEEKLY);
      expect(states(w)).toEqual(['out', 'trusted']);
      if (restoreFirst) w.undo(ann, ruling);
      later(w);
      w.teach(ann, WEEKLY, { role: 'against' });
      if (!restoreFirst) w.undo(ann, ruling);
      return states(w);
    };
    expect([denied(true), denied(false)]).toEqual([['disputed', 'disputed'], ['disputed', 'disputed']]);
  });

  it('a new row knows what others said since the ruling that it ends', () => {
    const w = world();
    w.teach(bob, WEEKLY);
    w.rule(ann, 'reject', w.ref(WEEKLY)!);
    later(w);
    expect(w.teach(ci, WEEKLY).outcome).toBe('withheld');
    expect(w.teach(ann, WEEKLY)).toMatchObject({ outcome: 'created', row: { knowledge_state: 'trusted', evidence_count: 2 } });
  });

  it('a row that is adopted late knows what was said of the claim since', () => {
    const w = world();
    w.adopt([{ claim: WEEKLY, state: 'trusted' }]);
    later(w);
    w.teach(ann, WEEKLY, { role: 'against' });
    w.now -= 5;
    w.adopt([{ claim: WEEKLY, state: 'trusted' }, { claim: WEEKLY, state: 'trusted', retired: true }]);
    expect(states(w)).toEqual(['disputed', 'disputed', 'out']);
  });

  it('teaching for more readers is no way around a denial', () => {
    const w = world();
    w.teach(ann, WEEKLY);
    w.teach(operator, WEEKLY, { role: 'against' });
    w.teach(ann, WEEKLY, { visibility: 'workspace' });
    expect(states(w)).toEqual(['disputed', 'disputed']);
  });

  it('a fact taught again for more readers is shown to them', () => {
    const w = world();
    w.teach(ann, WEEKLY);
    expect(w.teach(ann, WEEKLY, { visibility: 'workspace' })).toMatchObject({ outcome: 'created', row: { id: 2, visibility_class: 'workspace', knowledge_state: 'trusted' } });
    expect(w.teach(ann, WEEKLY, { visibility: 'workspace' }).outcome).toBe('supported');
    expect(w.teach(ann, WEEKLY).outcome).toBe('supported');
    w.teach(ann, WEEKLY, { role: 'against' });
    expect(states(w)).toEqual(['disputed', 'disputed']);
  });
});

describe('a row that maintenance put away', () => {
  it('comes back when somebody says it again, and not when old words are read again', () => {
    const w = world(0);
    w.say(0, WEEKLY);
    w.putAway(WEEKLY);
    later(w);
    expect(w.say(0, WEEKLY).row!.retired_at).not.toBeNull();
    expect(w.teach(bob, WEEKLY)).toMatchObject({ outcome: 'supported', row: { id: 1, knowledge_state: 'trusted', retired_at: null, retired_reason: null } });
  });

  it('comes back for the readers it was for, even if others still see the claim', () => {
    const w = world();
    w.teach(ann, WEEKLY);
    w.teach(ann, WEEKLY, { visibility: 'workspace' });
    w.putAway(WEEKLY);
    expect(w.teach(bob, WEEKLY).row!.id).toBe(1);
    expect(w.facts.get(2)!.retired_at).not.toBeNull();
    expect(w.teach(bob, WEEKLY, { visibility: 'workspace' }).row).toMatchObject({ id: 2, retired_at: null });
  });

  it('comes back when it is concluded anew', () => {
    const w = world();
    w.teach(ann, SMALL_TEAM);
    w.teach(ann, WEEKLY);
    w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!]);
    w.putAway(NO_REVIEW);
    w.derive(NO_REVIEW, [w.ref(WEEKLY)!]);
    expect(w.facts.get(w.ref(NO_REVIEW)!.id)).toMatchObject({ knowledge_state: 'provisional', retired_at: null });
  });

  it('stays out when a ruling took it back', () => {
    const w = world();
    w.teach(ann, WEEKLY);
    w.rule(ann, 'reject', w.ref(WEEKLY)!);
    later(w);
    expect(w.teach(ci, WEEKLY)).toMatchObject({ outcome: 'withheld', row: { retired_reason: 'wrong' } });
  });
});

describe('voices and rulings', () => {
  it('a model cannot rule over what a person said. A person confirms what it proposed', () => {
    const w = world(0);
    w.say(0, WEEKLY);
    const proposal = w.rule(model, 'reject', w.ref(WEEKLY)!);
    expect(proposal.act).toBe('propose');
    expect(w.standing(WEEKLY)).toBe('trusted');
    expect(() => w.approve(ci, proposal.ruling)).toThrow('only a person or an operator');
    expect(w.approve(bob, proposal.ruling).act).toBe('reject');
    expect(w.standing(WEEKLY)).toBe('rejected');
  });

  it('a restore gives back every earlier standing', () => {
    const w = world(0);
    w.say(0, SMALL_TEAM);
    w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!]);
    const before = w.nodes().map((node) => [node.node_id, node.standing, node.voices]);
    const { ruling } = w.rule(ann, 'withdraw', w.stretch(0, 0));
    expect(w.standing(NO_REVIEW)).toBe('rejected');
    expect(w.undo(model, ruling).act).toBe('propose');
    expect(w.standing(NO_REVIEW)).toBe('rejected');
    w.undo(bob, ruling);
    expect(w.nodes().map((node) => [node.node_id, node.standing, node.voices])).toEqual(before);
  });

  it('counts speakers: one person twice is one voice, two tools are trusted, any number of models is not', () => {
    const w = world(0, 0, 5, 6);
    w.say(0, WEEKLY);
    expect(w.say(1, WEEKLY).row).toMatchObject({ knowledge_state: 'trusted', evidence_count: 1 });
    w.teach(ci, SMALL_TEAM);
    expect(w.standing(SMALL_TEAM)).toBe('provisional');
    w.teach(linter, SMALL_TEAM);
    expect(w.standing(SMALL_TEAM)).toBe('trusted');
    w.say(2, NO_REVIEW);
    expect(w.say(3, NO_REVIEW).row).toMatchObject({ knowledge_state: 'candidate', evidence_count: 0 });
  });

  it('nobody is heard in a higher voice than the caller has', () => {
    const w = world(0);
    const { row } = w.run(admit.admit({ scope: w.row(0), principal: model, statement: w.statement(0, 0), claim: w.row(WEEKLY), role: 'for', now: w.now }));
    expect(row!.knowledge_state).toBe('candidate');
  });

  it('an echo is linked and never counted', () => {
    const w = world(0, 0, 5);
    w.say(0, WEEKLY, { stance: 'hedged' });
    expect(w.say(2, WEEKLY, { role: 'echo' })).toMatchObject({ outcome: 'withheld', row: { knowledge_state: 'provisional', evidence_count: 1 } });
    expect(w.say(2, SMALL_TEAM, { role: 'echo' })).toEqual({ row: null, outcome: 'withheld', conflicts: [] });
  });

  it('a denial replaces the support of its own speaker, and a later statement answers it', () => {
    const w = world(0, 0, 5, 1);
    w.say(0, WEEKLY);
    expect(w.say(1, WEEKLY, { role: 'against', stance: 'denied' })).toMatchObject({ outcome: 'opposed', row: { knowledge_state: 'disputed' } });
    w.say(2, WEEKLY);
    expect(w.standing(WEEKLY)).toBe('disputed');
    w.say(3, WEEKLY);
    expect(w.standing(WEEKLY)).toBe('trusted');
  });

  it('rows from before the upgrade keep their state, and yield to rulings and to a person', () => {
    const w = world();
    const rows = w.adopt([
      { claim: MYSQL, state: 'trusted' },
      { claim: POSTGRES, state: 'trusted' },
      { claim: WEEKLY, state: 'disputed' },
      { claim: SMALL_TEAM, state: 'trusted', retired: true },
      { claim: SMALL_TEAM, state: 'candidate' },
      { claim: NO_REVIEW, state: 'trusted', premise: false },
    ]);
    for (const row of rows) expect(w.facts.get(row.id)).toBe(row);
    expect(w.rebuild()).toEqual([]);
    later(w);
    expect(w.teach(ann, WEEKLY).row!.knowledge_state).toBe('trusted');
    w.teach(ann, MYSQL);
    expect([w.standing(MYSQL), w.standing(POSTGRES)]).toEqual(['trusted', 'superseded']);
    expect(w.rule(ann, 'reject', w.ref(NO_REVIEW)!).act).toBe('reject');
    expect(w.standing(NO_REVIEW)).toBe('rejected');
  });

  it('a row that an older version adds after a ruling does not end it', () => {
    const w = world();
    w.teach(ann, WEEKLY);
    w.rule(ann, 'reject', w.ref(WEEKLY)!);
    later(w);
    const [row] = w.adopt([{ claim: WEEKLY, state: 'trusted' }]);
    expect(w.facts.get(row.id)).toMatchObject({ knowledge_state: 'disputed', retired_reason: 'wrong' });
  });

  it('lines of a summary keep a value as history and lose what was withdrawn', () => {
    const w = world(0, 0);
    w.say(0, MYSQL);
    const line = (start: number): Ref => ({ kind: 'summary', id: 1, start, end: start + 9 });
    const lines = () => w.nodes().filter((node) => node.kind === 'part').map((node) => node.standing);
    const summarize = (start: number, from: admit.Basis[]) =>
      w.run(admit.derive({ scope: w.row(0), principal: operator, out: { part: line(start) }, from, recipe: 'summary', now: w.now }));
    summarize(0, [w.ref(MYSQL)!]);
    summarize(10, [w.statement(0, 1)]);
    later(w);
    w.teach(ann, POSTGRES);
    expect(lines()).toEqual(['provisional', 'provisional']);
    w.rule(ann, 'withdraw', w.stretch(0, 0));
    expect(lines()).toEqual(['rejected', 'provisional']);
  });
});

describe('rows from before the upgrade', () => {
  it('a row that 5.1.0 retired is archived, not denied: any new statement brings the fact back', () => {
    const w = world();
    w.adopt([{ claim: WEEKLY, state: 'trusted', retired: true }]);
    later(w);
    expect(w.teach(ann, WEEKLY, { ago: 60 }).outcome).toBe('withheld');
    expect(w.teach(ci, WEEKLY)).toMatchObject({ outcome: 'created', row: { knowledge_state: 'provisional', retired_at: null } });
  });

  it('a row that maintenance is known to have put away keeps its standing and comes back as it was', () => {
    const w = world();
    const row = { ...w.row(WEEKLY), tags: [], id: 1, knowledge_state: 'trusted', created_at: START - 9, retired_at: START - 1, retired_reason: 'maintenance' } as KnowledgeMemory;
    w.facts.set(1, row);
    w.run(adopt.adopt(w.row(0), [{ row }], w.now));
    expect(w.facts.get(1)).toBe(row);
    expect(w.teach(ci, WEEKLY)).toMatchObject({ outcome: 'supported', row: { id: 1, knowledge_state: 'trusted', retired_at: null } });
  });

  it('a conclusion adopted before its premise is refused', () => {
    const w = world();
    const [premise, conclusion] = [WEEKLY, NO_REVIEW].map((claim, i) => ({ ...w.row(claim), tags: [], id: i + 1, knowledge_state: 'trusted', created_at: START, retired_at: null }) as KnowledgeMemory);
    const adoption = (...rows: adopt.LegacyRow[]) => w.run(adopt.adopt(w.row(0), rows, w.now));
    expect(() => adoption({ row: conclusion, premises: [1] })).toThrow('fact 1 must be adopted before fact 2');
    expect(w.nodes()).toEqual([]);
    for (const row of [premise, conclusion]) w.facts.set(row.id, row);
    adoption({ row: premise });
    adoption({ row: conclusion, premises: [1] });
    w.rule(ann, 'reject', w.ref(WEEKLY)!);
    expect(w.standing(NO_REVIEW)).toBe('rejected');
  });
});

describe('what a commit writes', () => {
  it('settles a ruling that the store wrote by itself', () => {
    const w = world(0);
    w.say(0, SMALL_TEAM);
    w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!]);
    const written: Omit<BeliefRuling, 'event_id'> = {
      ruling_id: -1, act: 'withdraw', node_id: null, ref_kind: 'turn', ref_id: 1, start_offset: 0, end_offset: 10, reach: 'scope',
      home_scope: { tenant_id: 't', system_id: 'a', workspace_id: 'w', collaboration_id: '', scope_id: 's' }, claim_key: null, slot_key: null, value_key: null,
      ruled_at: w.now, by_principal: 'operator', by_voice: 'operator', reason: 'retired', refers_to: null, proposes: null, replacement: null, settled: false,
    };
    w.map.answer({ op: 'commit', batch: { rulings: [written] } });
    expect(w.standing(NO_REVIEW)).toBe('provisional');
    w.teach(ann, WEEKLY);
    expect([w.standing(SMALL_TEAM), w.standing(NO_REVIEW), w.map.rulings.get(1)!.settled]).toEqual(['rejected', 'rejected', true]);
  });

  it('leaves a notice for every kept receipt that it touches, and only for those', () => {
    const w = world(0);
    w.say(0, MYSQL);
    const asked = (id: number, question: string, label: string | null): Omit<BeliefReceipt, 'event_id'> => ({
      receipt_id: id, home_scope: { tenant_id: 't', system_id: 'a', workspace_id: 'w', collaboration_id: '', scope_id: 's' }, turn_id: null, label, question,
      asked_at: START, policy_hash: '', digest: '', context: { cut: '0', shown: [] }, due_at: null, outcome: null, closed_at: null,
    });
    w.map.answer({ op: 'commit', batch: { receipts: [asked(-1, 'Do we ship weekly?', 'release'), asked(-2, 'Which mysql?', 'db'), asked(-3, 'weekly?', null)] } });
    w.teach(ann, WEEKLY);
    expect([...w.map.notices.values()].map((notice) => [notice.receipt_id, notice.state])).toEqual([[1, 'pending']]);
  });

  it('a second reading of the same words writes nothing', () => {
    const w = world(0);
    w.say(0, WEEKLY);
    const rows = () => JSON.stringify([w.map.head, w.nodes(), [...w.map.supports.values()], [...w.facts.values()]]);
    const before = rows();
    expect(w.say(0, WEEKLY)).toMatchObject({ outcome: 'supported', row: { id: 1 } });
    expect(rows()).toBe(before);
  });

  it('a correction reads its dependents and not the rest of the store', () => {
    const reads = (unrelated: number) => {
      const w = world(0);
      w.say(0, SMALL_TEAM);
      w.derive(NO_REVIEW, [w.ref(SMALL_TEAM)!]);
      for (let i = 0; i < unrelated; i += 1) {
        const claim = { ...w.row(WEEKLY), fact: `unrelated ${i}`, normalized_fact: `unrelated ${i}` };
        w.run(admit.derive({ scope: w.row(0), principal: operator, out: { claim }, from: [w.statement(0, 1)], recipe: 'rule', now: w.now }));
      }
      let rows = 0;
      const answer = w.map.answer;
      w.map.answer = (request) => {
        const reply = answer(request);
        if (Array.isArray(reply)) rows += reply.length;
        return reply;
      };
      w.requests = [];
      w.rule(ann, 'withdraw', w.stretch(0, 0));
      expect(w.standing(NO_REVIEW)).toBe('rejected');
      return { rows, requests: w.requests.length };
    };
    expect(reads(500).requests).toBe(reads(5).requests);
    expect(reads(500).rows).toBeLessThanOrEqual(reads(5).rows + 1);
  });

  it('teaching a common fact reads nothing of the other scopes that hold it', () => {
    const reads = (others: number) => {
      const w = world();
      const teach = (scope_id: string) => {
        const claim = { ...w.row(MYSQL), scope_id };
        const statement = { ref: null, origin: scope_id, voice: 'person', occasion: null, stance: 'asserted', saidAt: null } as const;
        w.run(admit.admit({ scope: claim, principal: ann, statement, claim, role: 'for', now: w.now }));
      };
      for (let i = 0; i < others; i += 1) teach(`user ${i}`);
      const ruled = w.map.answer;
      let rows = 0;
      w.map.answer = (request) => {
        const reply = ruled(request);
        if (Array.isArray(reply)) rows += reply.length;
        return reply;
      };
      teach('new');
      teach('new');
      return rows;
    };
    expect(reads(300)).toBe(reads(0));
  });

  it('a rebuild finds a cached standing that the rows do not support', () => {
    const w = world(0);
    w.say(0, WEEKLY, { stance: 'hedged' });
    const [, claim] = w.nodes().sort((a, b) => (a.kind === 'source' ? -1 : 1) - (b.kind === 'source' ? -1 : 1));
    w.map.nodes.set(claim.node_id, { ...claim, standing: 'trusted', authority: 1 });
    expect(w.rebuild()).toMatchObject([{ node: { node_id: claim.node_id }, standing: { standing: 'provisional' } }]);
  });
});
