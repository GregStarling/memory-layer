import type { MemoryScope, ScopeLevel } from '../contracts/identity.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { KnowledgeClass, KnowledgeMemory, KnowledgeState } from '../contracts/types.js';
import type {
  Profile,
  ProfileEntry,
  ProfileOptions,
  ProfileSection,
  ProfileView,
} from '../contracts/profile.js';
import { groupBy } from './cluster.js';
import { nowSeconds } from './validation.js';

const COMMUNICATION_KEYWORD_PATTERNS = [
  'tone',
  'voice',
  'format',
  'style',
  'language',
  'verbose',
  'terse',
  'concise',
  'emoji',
  'markdown',
  'response',
  'communicate',
  'explain',
].map((kw) => new RegExp(`\\b${kw}\\b`, 'i'));

const ALL_SECTIONS: ProfileSection[] = [
  'identity',
  'preferences',
  'communication',
  'constraints',
  'workflows',
];

const LEVELS: Record<ProfileView, ScopeLevel> = {
  user: 'scope',
  operator: 'system',
  workspace: 'workspace',
};

export function classifyProfileSection(
  knowledgeClass: KnowledgeClass,
  fact: string,
): ProfileSection {
  if (knowledgeClass === 'identity') return 'identity';
  if (knowledgeClass === 'constraint') return 'constraints';
  if (knowledgeClass === 'procedure' || knowledgeClass === 'strategy') return 'workflows';
  if (knowledgeClass === 'anti_pattern') return 'constraints';

  if (knowledgeClass === 'preference') {
    if (COMMUNICATION_KEYWORD_PATTERNS.some((pattern) => pattern.test(fact))) {
      return 'communication';
    }
    return 'preferences';
  }

  // project_fact, episodic_fact default to preferences
  return 'preferences';
}

function knowledgeToEntry(km: KnowledgeMemory): ProfileEntry {
  return {
    knowledgeId: km.id,
    fact: km.fact,
    trustScore: km.trust_score,
    knowledgeState: km.knowledge_state,
    confidence: km.confidence,
    lastConfirmedAt: km.last_confirmed_at,
  };
}

export function buildProfileFromKnowledge(
  knowledge: KnowledgeMemory[],
  options: ProfileOptions = {},
): Profile {
  const { view = 'user', minimumTrustScore = 0, sections: requested = ALL_SECTIONS } = options;
  const states = statesShown(options);
  const shown = groupBy(
    knowledge.filter(
      (km) => states.includes(km.knowledge_state) && km.trust_score >= minimumTrustScore,
    ),
    (km) => [classifyProfileSection(km.knowledge_class, km.fact)],
  );
  const entriesOf = (section: ProfileSection): ProfileEntry[] =>
    requested.includes(section)
      ? (shown.get(section) ?? []).map(knowledgeToEntry).sort((a, b) => b.trustScore - a.trustScore)
      : [];
  return {
    view,
    sections: {
      identity: entriesOf('identity'),
      preferences: entriesOf('preferences'),
      communication: entriesOf('communication'),
      constraints: entriesOf('constraints'),
      workflows: entriesOf('workflows'),
    },
    generatedAt: nowSeconds(),
  };
}

/**
 * Provisional and disputed facts have to be asked for, so that agents do not personalize behavior
 * on low-confidence facts.
 */
function statesShown({ includeProvisional, includeDisputed }: ProfileOptions): KnowledgeState[] {
  return [
    'trusted',
    'candidate',
    ...(includeProvisional ? (['provisional'] as const) : []),
    ...(includeDisputed ? (['disputed'] as const) : []),
  ];
}

export async function getProfile(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  options: ProfileOptions = {},
): Promise<Profile> {
  const level = LEVELS[options.view ?? 'user'];
  if (level !== 'scope') {
    const knowledge = await adapter.getActiveKnowledgeCrossScope(scope, level);
    return buildProfileFromKnowledge(knowledge, options);
  }
  const knowledge = adapter.filterKnowledge
    ? await adapter.filterKnowledge(scope, { states: statesShown(options) })
    : await adapter.getActiveKnowledgeMemory(scope);
  return buildProfileFromKnowledge(knowledge, options);
}
