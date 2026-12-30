import { timingSafeEqual } from 'node:crypto';

import type { MemoryScope } from '../contracts/identity.js';
import { call } from '../contracts/native-sync.js';
import type { Calls } from '../contracts/native-sync.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { ask, type Program } from './belief/program.js';
import { normalizeFactText, type ExtractedFact } from './extractor.js';
import { programOn, type Proven, type Store } from './learn.js';
import { claimsOf, readStatement } from './claims/statements.js';

/** A fact of an export: its id, and its words with the note behind them. */
interface Line {
  id: number;
  text: string;
}

/** Ends a line of an export: the id of its fact, and the line as the store has signed it. */
const PROOF = /<!--\s*memory-layer\s+(\d{1,15})\s+([\da-f]{32})\s*-->[ \t\r]*$/m;
/** Where the next line of an export begins: at the mark of a list, or behind a comment. */
const ITEM = /^[ \t]*(?:[-*+]|\d+[.)])\s|\n(?<=-->[ \t\r]*\n)/m;
/** What an export may note behind a fact. */
const NOTE = / \([^()]*\)$/;

export const matchesProof = (given: unknown, expected?: string): boolean =>
  !!expected &&
  typeof given === 'string' &&
  /^[a-f0-9]{32}$/.test(given) &&
  Buffer.byteLength(expected) === 32 &&
  timingSafeEqual(Buffer.from(given), Buffer.from(expected));

const inOneLine = (text: string) => text.trim().replace(/\s+/g, ' ');

/** Shows that this memory gave out each of the lines. Empty if the store cannot sign. */
export function* proofsOf(store: Store, scope: MemoryScope, lines: Line[]): Calls<string[]> {
  if (lines.length === 0) return [];
  const texts = lines.map(({ id, text }) => `${id} ${inOneLine(text)}`);
  return (yield* call(store.sign?.(scope, texts) ?? null)) ?? [];
}

export const withProof = ({ id, text }: Line, proof?: string): string =>
  proof ? `${text} <!-- memory-layer ${id} ${proof} -->` : text;

/**
 * The lines of a text that end in a proof and are as they were exported but for their spaces, by
 * their words with and without the note: an extractor may take it for a sentence of its own.
 */
export function* provenIn(
  store: Store,
  scope: MemoryScope,
  content: string,
  facts: ExtractedFact[],
): Calls<{ fact: ExtractedFact; known?: Proven }[]> {
  const proven = new Map<string, Proven>();
  const given = content.split(ITEM).flatMap((item) => {
    const found = PROOF.exec(item);
    if (!found) return [];
    return [{ id: Number(found[1]), text: inOneLine(item.slice(0, found.index)), proof: found[2] }];
  });
  const proofs = yield* proofsOf(store, scope, given);
  const rows = new Map<number, KnowledgeMemory | null>();
  for (const [i, { id, text, proof }] of given.entries()) {
    if (!matchesProof(proof, proofs[i])) continue;
    const row = rows.get(id) ?? (yield* call(store.getKnowledgeMemoryById(id)));
    rows.set(id, row);
    // In a store that was put back from a copy the id may be gone, or be that of another fact.
    const said = row && inOneLine(row.fact);
    if (!row || (said !== text && said !== text.replace(NOTE, ''))) continue;
    const words = normalizeFactText(row.fact);
    const held = proven.get(words);
    const same = held && normalizeFactText(held.row.fact) === words;
    const fact = same ? held : { row, from: new Map<number, Proven[]>() };
    fact.from.set(id, []);
    fact.row = row;
    for (const key of [words, normalizeFactText(text)]) proven.set(key, fact);
    // One that says several things is read claim by claim, and is still the one fact that it was.
    for (const claim of claimsOf(readStatement(row.fact))) {
      const key = normalizeFactText(claim.text);
      if (!proven.has(key)) proven.set(key, fact);
    }
  }
  const lines: { fact: ExtractedFact; known?: Proven }[] = [];
  const bySource = new Map<Proven, (typeof lines)[number]>();
  const signed = new Map<number, Proven>();
  for (const fact of facts) {
    const known = proven.get(normalizeFactText(fact.fact));
    if (known && bySource.has(known)) continue;
    const line = { fact, known };
    lines.push(line);
    if (!known) continue;
    bySource.set(known, line);
    for (const id of known.from.keys()) signed.set(id, known);
  }
  if (signed.size < 2) return lines;
  yield* call(programOn(store, () => premises(signed), scope));

  // An extractor may give the conclusion first. Visit its premises first, once, even in a cycle.
  const waiting = lines.reverse();
  const visited = new Set<Proven>();
  const ordered: typeof lines = [];
  while (waiting.length) {
    const line = waiting.pop()!;
    const { known } = line;
    if (!known) ordered.push(line);
    else if (visited.has(known)) {
      if (bySource.delete(known)) ordered.push(line);
    } else {
      visited.add(known);
      waiting.push(line);
      for (const group of known.from.values())
        for (const input of group)
          if (!visited.has(input)) waiting.push(bySource.get(input)!);
    }
  }
  return ordered;
}

/** Only a premise proved in this document and required by every support can bind the copy. */
function* premises(signed: Map<number, Proven>): Program<void> {
  const keys = [...signed.keys()].map((id) => `fact:${id}`);
  const nodes = yield* ask({ op: 'find', by: 'ref', keys });
  const claims = new Map<number, number>();
  for (const node of nodes)
    if (node.kind === 'claim') claims.set(node.node_id, node.ref_id);
  const supports = yield* ask({ op: 'supports', out: [...claims.keys()] });
  const needed = new Map<number, number[]>();
  for (const { out_node, role, inputs } of supports) {
    if (role !== 'for') continue;
    const prior = needed.get(out_node);
    if (!prior) {
      needed.set(out_node, inputs.filter((id) => claims.has(id)));
    } else if (prior.length) {
      const basis = new Set(inputs);
      needed.set(out_node, prior.filter((id) => basis.has(id)));
    }
  }
  for (const [out, inputs] of needed) {
    const id = claims.get(out)!;
    const copy = signed.get(id)!;
    for (const input of inputs) {
      const parent = signed.get(claims.get(input)!);
      if (parent && parent !== copy) copy.from.get(id)!.push(parent);
    }
  }
}
