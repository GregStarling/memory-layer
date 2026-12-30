import type { FactConfidence, KnowledgeState } from './types.js';

export const PROFILE_VIEWS = ['user', 'operator', 'workspace'] as const;
export type ProfileView = (typeof PROFILE_VIEWS)[number];

export const PROFILE_SECTIONS = [
  'identity',
  'preferences',
  'communication',
  'constraints',
  'workflows',
] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

export interface ProfileEntry {
  knowledgeId: number;
  fact: string;
  trustScore: number;
  knowledgeState: KnowledgeState;
  confidence: FactConfidence;
  lastConfirmedAt: number | null;
}

export interface Profile {
  view: ProfileView;
  sections: Record<ProfileSection, ProfileEntry[]>;
  generatedAt: number;
}

export interface ProfileOptions {
  view?: ProfileView;
  minimumTrustScore?: number;
  /**
   * When true, include provisional-state knowledge in the profile.
   * Default: false — profiles only surface trusted knowledge so agents
   * cannot over-trust low-confidence entries and personalize incorrectly.
   */
  includeProvisional?: boolean;
  includeDisputed?: boolean;
  sections?: ProfileSection[];
}
