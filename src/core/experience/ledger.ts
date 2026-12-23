import { createHash } from 'crypto';

import { ConflictError, ValidationError } from '../../contracts/errors.js';
import type { LivedDecision, NewLivedDecision, Revocation, Situation } from '../../contracts/experience.js';

/**
 * Append-only store of lived decisions.
 *
 * Merging is a set union and revoking is a tombstone, so both are idempotent and
 * order-independent: hearing about a decision from a hundred agents counts it
 * once, and a revoked source stays revoked even if someone merges it back in.
 */
export interface ExperienceLedger {
  /** Returns how many decisions were new. */
  observe(decisions: NewLivedDecision | readonly NewLivedDecision[]): number;
  /** Returns how many decisions stopped counting. */
  revoke(source: string, reason: string, at?: number): number;
  merge(other: ExperienceLedger): void;
  /** Decisions that still count, in an order independent of insertion. */
  lived(): LivedDecision[];
  sources(): Array<{ source: string; decisions: number; revoked: boolean }>;
  revocations(): Revocation[];
  /** Hash of the decisions that still count. */
  digest(): string;
  toJSONL(): string;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function canonicalJSON(decision: LivedDecision): string {
  const situation = Object.entries(decision.situation).sort(([a], [b]) => compareText(a, b));
  return JSON.stringify([
    decision.id,
    decision.source,
    decision.at,
    situation,
    decision.action,
    decision.outcome,
    decision.correction ?? null,
  ]);
}

const FIELDS = new Set(['kind', 'id', 'source', 'at', 'situation', 'action', 'outcome', 'correction']);

/** Throws unless this is a plain object of non-empty text values. */
export function validateSituation(situation: unknown, owner = 'The situation'): asserts situation is Situation {
  if (situation === null || typeof situation !== 'object' || Array.isArray(situation)) {
    throw new ValidationError(`${owner} must be an object, such as {"day":"friday"}.`);
  }
  for (const [attribute, value] of Object.entries(situation)) {
    if (attribute.length === 0 || typeof value !== 'string' || value.length === 0) {
      throw new ValidationError(`${owner} may only hold non-empty text (check "${attribute}"). Write numbers as text.`);
    }
  }
}

function validate(input: NewLivedDecision & { kind?: unknown }): LivedDecision {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('A decision must be an object.');
  }
  if (input.kind !== undefined && input.kind !== 'lived') {
    throw new ValidationError(
      `Decision ${String(input.id)} is "${String(input.kind)}"; only lived decisions are evidence.`,
    );
  }
  for (const field of ['id', 'source', 'action'] as const) {
    if (typeof input[field] !== 'string' || input[field].length === 0) {
      throw new ValidationError(`Decision needs a non-empty "${field}".`);
    }
  }
  // A misspelled "correction" would otherwise vanish without a word.
  const stray = Object.keys(input).find((field) => !FIELDS.has(field));
  if (stray !== undefined) {
    throw new ValidationError(`Decision ${input.id} has an unknown field "${stray}". Put facts about the case in "situation".`);
  }
  if (!Number.isFinite(input.at)) {
    throw new ValidationError(`Decision ${input.id} needs a finite "at".`);
  }
  if (!Number.isFinite(input.outcome) || input.outcome < 0 || input.outcome > 1) {
    throw new ValidationError(`Decision ${input.id} needs an "outcome" from 0 to 1.`);
  }
  validateSituation(input.situation, `The situation of decision ${input.id}`);
  if (input.correction !== undefined && (typeof input.correction !== 'string' || !input.correction)) {
    throw new ValidationError(`Decision ${input.id}: "correction" must name an action.`);
  }
  return {
    kind: 'lived',
    id: input.id,
    source: input.source,
    at: input.at,
    situation: { ...input.situation },
    action: input.action,
    outcome: input.outcome,
    ...(input.correction === undefined ? {} : { correction: input.correction }),
  };
}

export function digestDecisions(decisions: readonly LivedDecision[]): string {
  const hash = createHash('sha256');
  for (const line of decisions.map(canonicalJSON).sort(compareText)) hash.update(line).update('\n');
  return hash.digest('hex');
}

/** Throws unless two decisions with one id are the same decision. */
export function assertSameDecision(a: LivedDecision, b: LivedDecision): void {
  if (a === b || canonicalJSON(a) === canonicalJSON(b)) return;
  throw new ConflictError(
    `Decision ${a.id} already exists with different content. Ids must be unique across agents; ` +
      'starting each with the name of its agent is enough.',
  );
}

export function createExperienceLedger(): ExperienceLedger {
  const counting = new Map<string, LivedDecision>();
  /** Decisions of revoked sources. Kept so that revoking can be undone, but their ids are free. */
  const revoked = new Map<string, LivedDecision>();
  const tombstones = new Map<string, Revocation>();
  const revokedKey = ({ source, id }: LivedDecision): string => JSON.stringify([source, id]);

  const lived = (): LivedDecision[] => [...counting.values()].sort((a, b) => a.at - b.at || compareText(a.id, b.id));

  const ledger: ExperienceLedger = {
    observe(input) {
      // Validate and check the whole batch first, so a bad entry changes nothing.
      const batches = [new Map<string, LivedDecision>(), new Map<string, LivedDecision>()];
      for (const entry of Array.isArray(input) ? input : [input as NewLivedDecision]) {
        const decision = validate(entry);
        const gone = tombstones.has(decision.source);
        const [held, batch, key] = gone ? [revoked, batches[1], revokedKey(decision)] : [counting, batches[0], decision.id];
        const known = batch.get(key) ?? held.get(key);
        if (!known) batch.set(key, decision);
        // What no longer counts cannot conflict with anything.
        else if (!gone) assertSameDecision(known, decision);
      }
      for (const [key, decision] of batches[0]) counting.set(key, decision);
      for (const [key, decision] of batches[1]) revoked.set(key, decision);
      return batches[0].size + batches[1].size;
    },
    revoke(source, reason, at = Date.now()) {
      if (!source) throw new ValidationError('Name the source to revoke.');
      const known = tombstones.get(source);
      // The first revocation stands, in whichever order two logs are merged.
      if (known && (known.at < at || (known.at === at && known.reason <= reason))) return 0;
      tombstones.set(source, { source, reason, at });
      const removed = [...counting.values()].filter((decision) => decision.source === source);
      for (const decision of removed) {
        counting.delete(decision.id);
        revoked.set(revokedKey(decision), decision);
      }
      return removed.length;
    },
    merge(other) {
      const maps: Array<Map<string, unknown>> = [counting, revoked, tombstones];
      const before = maps.map((map) => [...map]);
      const decisions = other.lived();
      // Revocations first: an id that only a revoked source holds is no conflict.
      for (const { source, reason, at } of other.revocations()) ledger.revoke(source, reason, at);
      try {
        ledger.observe(decisions);
      } catch (error) {
        maps.forEach((map, i) => {
          map.clear();
          for (const [key, value] of before[i]) map.set(key, value);
        });
        throw error;
      }
    },
    lived,
    sources() {
      const counts = new Map<string, number>();
      for (const source of tombstones.keys()) counts.set(source, 0);
      for (const { source } of [...counting.values(), ...revoked.values()]) counts.set(source, (counts.get(source) ?? 0) + 1);
      return [...counts]
        .sort(([a], [b]) => compareText(a, b))
        .map(([source, count]) => ({ source, decisions: count, revoked: tombstones.has(source) }));
    },
    revocations: () => [...tombstones.values()].sort((a, b) => compareText(a.source, b.source)),
    digest: () => digestDecisions(lived()),
    toJSONL() {
      const lines = [...counting.values(), ...revoked.values()].map((decision) => JSON.stringify(decision));
      for (const revocation of tombstones.values()) {
        lines.push(JSON.stringify({ kind: 'revoked', ...revocation }));
      }
      return lines.length > 0 ? `${lines.join('\n')}\n` : '';
    },
  };
  return ledger;
}

/** Rebuild a ledger from an append-only log. Reports the line number of a bad line. */
export function parseExperienceLedger(jsonl: string): ExperienceLedger {
  const ledger = createExperienceLedger();
  const observed: NewLivedDecision[] = [];
  jsonl.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const entry = JSON.parse(line);
      if (entry?.kind === 'revoked') ledger.revoke(entry.source, entry.reason ?? '', entry.at);
      else observed.push(validate(entry));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ValidationError(`Line ${index + 1}: ${detail}`, { cause: error });
    }
  });
  ledger.observe(observed);
  return ledger;
}
