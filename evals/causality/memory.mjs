/**
 * memory-layer itself, through its public API: an in-memory store, the default offline
 * extractor, and `memory.belief`. An operation the library does not have is left out.
 */
import { startClock, stopClock } from '../agent-life/clock.mjs';

/** Compacts, and so extracts, after every turn. */
const EVERY_TURN = {
  softTurnThreshold: 1,
  hardTurnThreshold: 1,
  softRetainTurns: 0,
  hardRetainTurns: 0,
  softScoreThreshold: 0,
  hardScoreThreshold: 0,
  floorTurns: 0,
  floorTokens: 0,
};
const EVER = { start_at: 0, end_at: 2_000_000_000 };

export function memoryLayer(library) {
  return {
    name: 'memory-layer',
    async open({ seed, events }) {
      const scope = { tenant_id: 'causality', system_id: 'referee', workspace_id: 'referee', scope_id: `case-${seed}` };
      startClock(events[0].at * 1000);
      const adapter = library.createInMemoryAdapter();
      const memory = library.createMemory({ adapter, scope, policies: { monitor: EVERY_TURN } });
      const refs = new Map();
      for (const event of events) {
        startClock(event.at * 1000);
        if (event.legacy) {
          // As an older version wrote it: a row, and no record of where it came from.
          const row = adapter.insertKnowledgeMemory({
            ...scope,
            fact: event.text,
            fact_type: 'reference',
            knowledge_state: 'trusted',
            source: 'user_stated',
            confidence: 'high',
          });
          refs.set(event.id, { kind: 'fact', id: row.id });
        } else {
          const turn = await memory.processTurn('user', event.text, event.speaker);
          refs.set(event.id, { kind: 'turn', id: turn.id });
        }
      }
      const end = events.at(-1).at;
      const questions = new Set(events.filter((event) => event.asks).map((event) => refs.get(event.id).id));
      const facts = async () =>
        (await memory.recall(EVER)).knowledge.map((row) => ({
          id: row.id,
          text: row.fact,
          current: !row.superseded_by_id && !row.retired_at,
          fromQuestion: row.source_turn_ids.length > 0 && row.source_turn_ids.every((id) => questions.has(id)),
        }));
      return {
        belief: memory.belief,
        refs,
        facts,
        async claim(value) {
          // A question that was stored as a fact is not the claim.
          const about = (await facts()).filter((fact) => !fact.fromQuestion && fact.text.includes(value));
          const found = about.find((fact) => fact.current) ?? about[0];
          return found ? { kind: 'fact', id: found.id } : null;
        },
        async receipt(question) {
          startClock((end + 60) * 1000);
          const { receipt = null } = await memory.getContext(question);
          // Which is stored with the answer, for replay to find.
          await memory.processTurn('assistant', 'Noted.');
          return receipt;
        },
        start: { time: events[0].at - 1 },
        end: { time: end + 60 },
        async close() {
          await memory.close();
          stopClock();
        },
      };
    },
  };
}
