import { createHash } from 'crypto';

import { ValidationError } from '../../contracts/errors.js';
import type { CompiledExperience, LessonProvenance } from '../../contracts/experience.js';
import { countTokensConservatively, renderExperience } from './artifact.js';
import { leastSuccess, vouchers, weigh, withoutLessons } from './evidence.js';

export interface InheritedRevocation {
  compiled: CompiledExperience;
  /** Lessons that rested on the revoked source and are gone. */
  removed: LessonProvenance[];
  /** Lessons that used the source but stand without it. */
  kept: LessonProvenance[];
  /** Lessons the source never touched. */
  untouched: number;
}

/**
 * Revoke a source from an artifact whose raw decisions are out of reach.
 *
 * An heir holds lessons and counts, not decisions, so this can take away what
 * rested on the source but cannot restore a lesson the source had suppressed.
 * For an exact result, recompile where the decisions live and pass it on again.
 */
export function revokeInherited(
  compiled: CompiledExperience,
  source: string,
  reason: string,
  options: { at?: number; minTrials?: number; countTokens?: (text: string) => number } = {},
): InheritedRevocation {
  const { artifact, provenance } = compiled;
  const digest = createHash('sha256').update(artifact.text).digest('hex');
  if (digest !== provenance.artifactDigest) {
    throw new ValidationError('This provenance belongs to a different artifact.');
  }
  const minTrials = options.minTrials ?? 8;
  const countTokens = options.countTokens ?? countTokensConservatively;
  const removed: LessonProvenance[] = [];
  const kept: LessonProvenance[] = [];
  let untouched = 0;
  const standing = provenance.lessons.flatMap((entry) => {
    if (!Object.hasOwn(entry.evidence, source)) {
      untouched += 1;
      return [entry];
    }
    const { [source]: _revoked, ...evidence } = entry.evidence;
    const left = Object.values(evidence);
    const { cases, right } = weigh(left);
    const tooFew = cases < (entry.lesson.tentative ? minTrials / 2 : minTrials);
    const works = right > cases * leastSuccess(left, provenance.guess);
    if (tooFew || !works || vouchers(left, provenance.guess) < provenance.minSources) {
      removed.push(entry);
      return [];
    }
    const next = { ...entry, evidence, counterexamples: entry.counterexamples.filter((failure) => failure.source !== source) };
    kept.push(next);
    return [next];
  });
  const lessons = withoutLessons(standing, removed);
  const text = renderExperience(lessons.map(({ lesson }) => lesson));
  return {
    compiled: {
      artifact: { ...artifact, text, tokens: text ? countTokens(text) : 0, lessonCount: lessons.length },
      provenance: {
        ...provenance,
        artifactDigest: createHash('sha256').update(text).digest('hex'),
        lessons,
        revocations: [
          ...provenance.revocations.filter((entry) => entry.source !== source),
          { source, reason, at: options.at ?? Date.now() },
        ],
      },
    },
    removed,
    kept,
    untouched,
  };
}
