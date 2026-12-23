/**
 * One hundred generations in a changing world.
 *
 *   node evals/experience/lineage.mjs --worlds 1-3 --jobs 4 [--out file]
 *
 * Every generation starts empty, lives 1,000 decisions in three of the nine
 * known problem families, and passes on at most 2,048 tokens. Every ten
 * generations two rules reverse. At generation 30 a confident falsehood is
 * planted at the top of the inheritance.
 *
 *   compiled   inherits lessons and tests them against its own life
 *   tradition  inherits lessons and never questions them; adds its own below
 *   orphan     inherits nothing
 *   revoked    as compiled, and the planted source is revoked the moment it appears
 */
import { createHash } from 'node:crypto';

import { countTokensConservatively, readExperience, renderExperience } from '../../dist/core/experience/artifact.js';
import { compileExperience, lessonId } from '../../dist/core/experience/compiler.js';
import { revokeInherited } from '../../dist/core/experience/inherit.js';
import { mean, round, runBenchmark } from './runner.mjs';
import { createRandom, createWorld, liveCareer } from './worlds.mjs';

const GENERATIONS = 100;
const DECISIONS = 1000;
const PLANTED_AT = 30;
const PLANTED_SOURCE = 'rumour';
const BUDGET = 2048;

/** A falsehood about a quarter of all situations, with impressive fake evidence. */
function plant(compiled, world) {
  const value = world.base.values[0];
  const truth = world.answer({ [world.base.name]: value });
  const lesson = {
    when: [{ attribute: world.base.name, value }],
    action: world.actions.find((action) => action !== truth),
    tentative: false,
  };
  const entry = {
    id: lessonId(lesson),
    lesson,
    evidence: { [PLANTED_SOURCE]: { trials: 5000, successes: 4900, corrections: 0, decisions: [] } },
    alternatives: { trials: 0, successes: 0, corrections: 0 },
    validFrom: 0,
    silentWhen: [],
    counterexamples: [],
    effect: { mean: 0.2, low: 0.19, high: 0.21 },
    parents: [],
  };
  const lessons = [entry, ...compiled.provenance.lessons.filter(({ id }) => id !== entry.id)];
  const text = renderExperience(lessons.map((item) => item.lesson));
  return { id: entry.id, lesson, text, lessons };
}

function inheritFrom(text, provenance, decisions) {
  return compileExperience(decisions, { budget: BUDGET, ...(text ? { inherit: { text, provenance } } : {}) });
}

function addBelow(parentText, own) {
  const parent = readExperience(parentText).lessons;
  const known = new Set(parent.map(lessonId));
  const lessons = [...parent];
  for (const lesson of readExperience(own).lessons) {
    if (known.has(lessonId(lesson))) continue;
    if (countTokensConservatively(renderExperience([...lessons, lesson])) > BUDGET) break;
    lessons.push(lesson);
  }
  return renderExperience(lessons);
}

function runWorld(seed) {
  const world = createWorld(seed, { flipShare: 0 });
  const rng = createRandom(seed * 49979687 + 5);
  const known = world.families.filter((family) => !family.heldOut);
  const variants = {
    compiled: { text: '', provenance: undefined },
    tradition: { text: '' },
    orphan: { text: '' },
    revoked: { text: '', provenance: undefined },
  };
  const scores = Object.fromEntries(Object.keys(variants).map((name) => [name, []]));
  const tokens = Object.fromEntries(Object.keys(variants).map((name) => [name, []]));
  const believes = { compiled: [], tradition: [], revoked: [] };
  let planted = null;
  let revocation = null;

  for (let g = 0; g < GENERATIONS; g += 1) {
    if (g > 0 && g % 10 === 0) {
      for (const rule of rng.shuffle(world.rules.slice(4, 40)).slice(0, 2)) {
        rule.action = rng.pick(world.actions.filter((action) => action !== rule.action));
      }
    }
    const families = rng.shuffle(known).slice(0, 3);
    const questions = Array.from({ length: 400 }, (_, i) => {
      const situation = world.situation(rng, i % 2 ? rng.pick(known) : rng.pick(world.families.filter((f) => f.heldOut)), 0);
      return { situation, answer: world.answer(situation) };
    });
    for (const [name, state] of Object.entries(variants)) {
      if (g === PLANTED_AT && name !== 'orphan') {
        const lie = plant({ provenance: state.provenance ?? { lessons: [] } }, world);
        planted = lie;
        if (name === 'tradition') {
          state.text = renderExperience([lie.lesson, ...readExperience(state.text).lessons]);
        } else {
          state.text = lie.text;
          state.provenance = { ...state.provenance, lessons: lie.lessons };
        }
        if (name === 'revoked') {
          const compiled = {
            artifact: { text: state.text, tokens: 0, budget: BUDGET, lessonCount: lie.lessons.length },
            provenance: { ...state.provenance, artifactDigest: createHash('sha256').update(state.text).digest('hex') },
          };
          const result = revokeInherited(compiled, PLANTED_SOURCE, 'never happened', { at: 0 });
          revocation = { removed: result.removed.length, untouched: result.untouched };
          state.text = result.compiled.artifact.text;
          state.provenance = result.compiled.provenance;
        }
      }
      const reader = readExperience(state.text);
      const { decisions } = liveCareer(world, {
        length: GENERATIONS * DECISIONS,
        from: g * DECISIONS,
        to: (g + 1) * DECISIONS,
        flipAt: 0,
        badDay: null,
        families,
        agent: `${name}-${g}`,
        advise: state.text ? (situation) => reader.decide(situation).action : null,
      });
      if (name === 'orphan') state.text = compileExperience(decisions, { budget: BUDGET }).artifact.text;
      else if (name === 'tradition') {
        state.text = addBelow(state.text, compileExperience(decisions, { budget: BUDGET }).artifact.text);
      } else {
        const next = inheritFrom(state.text, state.provenance, decisions);
        state.text = next.artifact.text;
        state.provenance = next.provenance;
      }
      const heir = readExperience(state.text);
      scores[name].push(
        round(mean(questions.map(({ situation, answer }) => {
          const { action } = heir.decide(situation);
          return action === null ? 1 / 6 : Number(action === answer);
        }))),
      );
      tokens[name].push(countTokensConservatively(state.text));
      if (planted && name in believes) {
        // Share of the affected situations in which the falsehood still speaks.
        const affected = questions.filter(({ situation }) => situation[world.base.name] === world.base.values[0]);
        believes[name].push(
          round(mean(affected.map(({ situation }) => {
            const { lessonIndex } = heir.decide(situation);
            return Number(lessonIndex !== null && lessonId(heir.lessons[lessonIndex]) === planted.id);
          }))),
        );
      }
    }
  }
  const gone = (name) => {
    const at = believes[name].findIndex((_, i) => believes[name].slice(i).every((share) => share === 0));
    return at === -1 ? null : at + (name === 'revoked' ? 0 : 1);
  };
  return {
    seed,
    scores,
    tokens: Object.fromEntries(Object.entries(tokens).map(([name, list]) => [name, { max: Math.max(...list), last: list.at(-1) }])),
    generationsToForgetFalsehood: { compiled: gone('compiled'), tradition: gone('tradition'), revoked: gone('revoked') },
    revocation,
  };
}

function summarise(worlds) {
  const span = (name, from, to) => round(mean(worlds.map(({ scores }) => mean(scores[name].slice(from, to)))));
  return {
    score: Object.fromEntries(
      Object.keys(worlds[0].scores).map((name) => [
        name,
        {
          generations1to10: span(name, 0, 10),
          generations21to30: span(name, 20, 30),
          generation31: span(name, 30, 31),
          generations32to41: span(name, 31, 41),
          generations91to100: span(name, 90, 100),
        },
      ]),
    ),
    generationsToForgetFalsehood: Object.fromEntries(
      ['compiled', 'tradition', 'revoked'].map((name) => [name, worlds.map((w) => w.generationsToForgetFalsehood[name])]),
    ),
    maxTokens: Math.max(...worlds.map(({ tokens }) => tokens.compiled.max)),
  };
}

await runBenchmark(import.meta.url, 'lineage', runWorld, summarise);
