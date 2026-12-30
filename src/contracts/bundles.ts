import type { Principal, SourceInput } from './belief.js';
import type { MemoryScope, ScopeLevel } from './identity.js';
import type { KnowledgeClass, KnowledgeMemory, Playbook } from './types.js';

export interface MemoryBundle {
  name: string;
  version: string;
  facts: KnowledgeMemory[];
  playbooks: Playbook[];
  /** Why the facts are believed. A bundle from before 6.0 has none. @experimental */
  beliefs?: BundledBeliefs;
  /** `leftOut` names what the memory holds besides and the bundle does not. */
  metadata: Record<string, unknown>;
  exportedAt: string;
}

/** What stands behind the facts of a bundle, which are named by their ids there. @experimental */
export interface BundledBeliefs {
  said: BundledWord[];
  /** What was concluded from other facts, and stands while they do. */
  concluded: { fact: number; from: number[]; recipe: string }[];
  /** The claims that a fact has taken the place of. */
  rulings: BundledRuling[];
}

/** What somebody said for a fact, or against it. @experimental */
export interface BundledWord extends Omit<SourceInput, 'ref'> {
  fact: number;
  role: 'for' | 'against';
}

/** @experimental */
export interface BundledRuling {
  /** The claim that was corrected, in its own words. */
  claim: string;
  act: 'reject' | 'close';
  by: Principal;
  reason: string;
  ruledAt: number;
  /** The fact that is so instead. */
  replacement: number;
}

export interface BundleExportOptions {
  scope: MemoryScope;
  includeTags?: string[];
  knowledgeClassFilter?: KnowledgeClass[];
}

export const BUNDLE_CONFLICT_RESOLUTIONS = ['skip', 'overwrite', 'merge', 'trust_higher'] as const;
export type BundleConflictResolution = (typeof BUNDLE_CONFLICT_RESOLUTIONS)[number];

export interface BundleImportOptions {
  conflictResolution: BundleConflictResolution;
  targetScope: MemoryScope;
  /** Believes the sender: who said what, how the facts stood, and who may read them. */
  preserveTrust?: boolean;
  /** Who imports it. A person if nobody is named. @experimental */
  principal?: Principal;
  /** The widest level that they may read, if it is not the tenant. @experimental */
  keyLevel?: ScopeLevel;
}
