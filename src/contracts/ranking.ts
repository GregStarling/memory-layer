import type { NormalizedMemoryScope } from './identity.js';
import type { KnowledgeMemory } from './types.js';

/**
 * Standing facts of one scope that differ in rank only by time and question. Each number is
 * the most favourable one in the cell, so no fact in it can score higher than the cell does.
 * @experimental
 */
export interface RankCell
  extends
    NormalizedMemoryScope,
    Pick<
      KnowledgeMemory,
      | 'visibility_class'
      | 'knowledge_state'
      | 'knowledge_class'
      | 'fact_type'
      | 'trust_score'
      | 'evidence_count'
      | 'access_count'
      | 'contradiction_score'
      | 'last_accessed_at'
      /** Only a note that says it was stored on purpose. */
      | 'verification_notes'
    > {
  /** Names the cell within its scope. */
  key: string;
}

/** What ranking reads of a fact besides its cell. @experimental */
export type RankEntry = Pick<
  KnowledgeMemory,
  | 'id'
  | 'fact'
  | 'slot_key'
  | 'trust_score'
  | 'evidence_count'
  | 'access_count'
  | 'contradiction_score'
  | 'last_accessed_at'
  | 'created_at'
>;

/** @experimental */
export type RankRequest =
  | { op: 'cells' }
  /** Entries of the cell behind `after`: last used first, then `id` DESC. */
  | { op: 'entries'; cell: RankCell; after: RankEntry | null; limit: number }
  /** Those of the facts that stand and that the reader may see, in no particular order. */
  | { op: 'facts'; ids: number[] }
  | LinkRequest;

/**
 * Asks for the facts with the largest share of their words among the given ones. Facts in the slots
 * `without` are left out. For each number of words that a fact can share, `limit` of them are looked
 * for, so with more than one word more than `limit` may be named.
 * @experimental
 */
export interface LinkRequest {
  op: 'linked';
  words: string[];
  without: string[];
  limit: number;
}

/** @experimental */
export interface LinkedFacts {
  ids: number[];
  /** No other fact that was asked for has a larger share, from 0 to 1. */
  most: number;
}

/** @experimental */
export interface RankReplies {
  cells: RankCell[];
  entries: RankEntry[];
  facts: KnowledgeMemory[];
  linked: LinkedFacts;
}

/** @experimental */
export type RankReply = RankReplies[RankRequest['op']];

/** All that it is told is of one moment, whatever is written meanwhile. @experimental */
export type RankProgram<T> = () => Generator<RankRequest, T, RankReply>;
