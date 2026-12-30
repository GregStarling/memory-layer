import type { MemoryScope } from './identity.js';

export const DERIVED_OUTPUT_TYPES = [
  'playbook_candidate',
  'coding_rule',
  'anti_pattern',
  'project_summary',
] as const;
export type BuiltInDerivedOutputType = (typeof DERIVED_OUTPUT_TYPES)[number];

/**
 * Output type for derivation. Accepts built-in types and custom string
 * types registered via registerDerivationHandler().
 */
export type DerivedOutputType = BuiltInDerivedOutputType | (string & {});

export interface DerivedOutput {
  type: DerivedOutputType;
  content: string;
  confidence: number;
  sourceKnowledgeIds: number[];
  rationale: string;
}

export interface DeriveOptions {
  outputTypes?: DerivedOutputType[];
  scope?: MemoryScope;
  maxOutputs?: number;
}
