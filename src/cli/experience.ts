import { createHash } from 'crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { basename, dirname, join, relative, resolve } from 'path';

import { ConflictError, ValidationError } from '../contracts/errors.js';
import type {
  CompiledExperience,
  ExperienceProvenance,
  LivedDecision,
  NewLivedDecision,
  Tally,
} from '../contracts/experience.js';
import { ARTIFACT_HEADER, readExperience, renderLesson } from '../core/experience/artifact.js';
import { compileExperience, countRetellingsOnce, lessonId } from '../core/experience/compiler.js';
import { noEvidence, total } from '../core/experience/evidence.js';
import {
  dreamOfConflicts,
  findSuspectedLimits,
  selectEssential,
  type SuspectedLimit,
} from '../core/experience/dream.js';
import { revokeInherited } from '../core/experience/inherit.js';
import {
  parseExperienceLedger,
  validateSituation,
  type ExperienceLedger,
} from '../core/experience/ledger.js';

export const EXPERIENCE_HELP = `
memory-layer experience - turn what an agent lived through into lessons another agent can use

Usage:
  memory-layer experience record   --log <file> --decision <json>
  memory-layer experience compile  --log <file> --out <file> [--inherit <file>] [--budget 2048]
                                   [--min-sources 1] [--hunches yes]
  memory-layer experience decide   --from <file> --situation <json>
  memory-layer experience explain  --from <file> [--situation <json>]
  memory-layer experience dream    --log <file> --from <file>
  memory-layer experience sources  --log <file>
  memory-layer experience revoke   --source <name> --reason <text> (--log <file> [--out <file>] | --from <file>)
  memory-layer experience merge    --log <file> --other <file>
  memory-layer experience trim     --log <file> --keep <number> --out <file>

A decision:
  {"id":"ana-1","source":"ana/2026-03-10","at":1773133200000,"situation":{"service":"billing","day":"friday"},
   "action":"deploy","outcome":0,"correction":"wait"}

  id          unique across every agent whose logs may be merged; start it with the agent's name
  source      what you would revoke if it proved wrong: a person, a day, a tool
  at          when it happened, as a number that grows with time; newer outcomes count for more.
              Record it finely, in milliseconds say: see --min-sources
  situation   the facts known before deciding, as text
  outcome     from 0 (failed) to 1 (worked)
  correction  optional: what should have been done. Worth recording, because it teaches most.

"compile" writes the lessons to <file>. Give that text to any agent; it needs nothing else.
Beside it, <file>.provenance.json records the evidence behind each lesson. Keep it: "explain"
and "revoke" need it. It names your sources, so check it before sharing.

--min-sources 2 keeps only lessons that worked for at least two sources. Use it before sharing
outside your team, and whenever a single bad source would be costly. A decision that two
sources tell with the same situation, action, outcome and "at" counts once and vouches for
neither, so that a copied log is not a second source.
--hunches no leaves out lessons marked "?", which rest on little evidence.

"revoke --source 'ana/*'" revokes every source that starts with ana/. To undo a revocation, delete
its line from the log and compile again; if one of its ids has been used again since, the log
names that line, and one of the two ids has to change. "trim" writes a smaller log holding the
decisions most worth keeping; the original is not touched.
"revoke --from" is for lessons whose log you do not have. It cannot be undone, so keep a copy.
A log whose last line was cut off is still read, without that line. Commands that write a log,
that one or another from it, wait until you have completed or deleted the line.
`;

type Flags = Record<string, string>;

function parseFlags(args: readonly string[], allowed: readonly string[]): Flags {
  const flags: Flags = {};
  for (let at = 0; at < args.length; at += 2) {
    const name = args[at].replace(/^--/, '');
    if (!args[at].startsWith('--') || !allowed.includes(name)) {
      throw new ValidationError(
        `Unknown option ${args[at]}. Expected ${allowed.map((flag) => `--${flag}`).join(', ')}.`,
      );
    }
    if (args[at + 1] === undefined) throw new ValidationError(`--${name} needs a value.`);
    flags[name] = args[at + 1];
  }
  return flags;
}

function need(flags: Flags, ...names: string[]): string[] {
  const missing = names.filter((name) => flags[name] === undefined);
  if (missing.length > 0)
    throw new ValidationError(`Missing ${missing.map((name) => `--${name}`).join(' and ')}.`);
  return names.map((name) => flags[name]);
}

function wholeNumber(flags: Flags, name: string, fallback: number): number {
  if (flags[name] === undefined) return fallback;
  const value = Number(flags[name]);
  if (!Number.isInteger(value) || value < 1)
    throw new ValidationError(`--${name} must be a whole number above 0.`);
  return value;
}

function yesOrNo(flags: Flags, name: string, fallback: boolean): boolean {
  if (flags[name] === undefined) return fallback;
  if (flags[name] !== 'yes' && flags[name] !== 'no')
    throw new ValidationError(`--${name} must be yes or no.`);
  return flags[name] === 'yes';
}

function parseJSON<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new ValidationError(`${what} is not valid JSON: ${(error as Error).message}`);
  }
}

function parseSituation(text: string): Record<string, string> {
  const situation = parseJSON<unknown>(text, '--situation');
  validateSituation(situation, '--situation');
  return situation;
}

function open(file: string, what: string): string {
  if (!existsSync(file)) throw new ValidationError(`No ${what} at ${file}.`);
  if (statSync(file).isDirectory()) throw new ValidationError(`${file} is a folder.`);
  return readFileSync(file, 'utf8');
}

/** Refuse to write where that would destroy something or cannot work. */
function checkOutput(
  out: string,
  inputs: readonly (string | undefined)[],
  replaceable: (text: string) => boolean,
): void {
  if (!existsSync(dirname(resolve(out))))
    throw new ValidationError(`No folder at ${dirname(out)}.`);
  if (!existsSync(out)) return;
  const same = inputs.find(
    (input) => input && existsSync(input) && realpathSync(input) === realpathSync(out),
  );
  if (same)
    throw new ValidationError(
      `--out would overwrite ${same}, which this command reads. Choose another name.`,
    );
  if (!replaceable(open(out, 'file'))) {
    throw new ValidationError(
      `${out} already exists and holds something else. Choose another name.`,
    );
  }
}
const isLessons = (text: string): boolean =>
  text.trim() === '' || text.startsWith(ARTIFACT_HEADER.split('\n')[0]);
const isProvenance = (text: string): boolean => text.includes('"artifactDigest"');

/** Write all of these files or none. Readers see the old file or the new one, never half of either. */
function replaceFiles(files: Record<string, string>): void {
  const drafts = Object.entries(files).map(([file, text]) => {
    const target = realPath(file);
    if (!existsSync(target)) return { target, text, mode: undefined };
    // Replacing a file needs no permission to write it, so ask.
    try {
      accessSync(target, constants.W_OK);
    } catch {
      throw new ValidationError(`${file} is read-only. Nothing changed.`);
    }
    // A private file stays private.
    return { target, text, mode: statSync(target).mode & 0o777 };
  });
  const nameOf = (target: string): string => `${target}.${process.pid}.tmp`;
  for (const { target, text, mode } of drafts) {
    writeFileSync(nameOf(target), text, { mode });
    if (mode !== undefined) chmodSync(nameOf(target), mode);
  }
  for (const { target } of drafts) renameSync(nameOf(target), target);
}

/** The one path a file has, whatever links lead to it. */
function realPath(file: string): string {
  if (existsSync(file)) return realpathSync(file);
  return join(realpathSync(dirname(resolve(file))), basename(file));
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

/**
 * Change a file while no other process does. What the change depends on has to be
 * read inside, or it may be out of date by the time it is written.
 */
function changing<T>(file: string, change: () => T): T {
  if (!existsSync(dirname(resolve(file))))
    throw new ValidationError(`No folder at ${dirname(file)}.`);
  const lock = `${realPath(file)}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() > deadline) {
        throw new ConflictError(
          `${file} is being changed by another process. If none is running, delete ${lock}.`,
        );
      }
      Atomics.wait(PAUSE, 0, 0, 20);
    }
  }
  try {
    return change();
  } finally {
    unlinkSync(lock);
  }
}

const openLedger = (file: string): ExperienceLedger =>
  parseExperienceLedger(open(file, 'decision log'));
const leftOut = (file: string, { cutLine }: ExperienceLedger): string[] =>
  cutLine ? [`Line ${cutLine.line} of ${file} was cut off and is left out: ${cutLine.text}`] : [];

/** Says why sources that seem to agree may vouch for nothing. */
function retellings(ledger: ExperienceLedger, minSources: number): string[] {
  const retold = minSources > 1 ? countRetellingsOnce(ledger.lived()).retold.size : 0;
  if (retold === 0) return [];
  return [
    `Counted once and vouching for no source: ${count(retold, 'decision')} told under more than one source name, with the same ` +
      'situation, action, outcome and "at". If they were lived separately, record "at" more finely.',
  ];
}

/**
 * A log to write from. What is written would not hold a cut line, which may be a
 * revocation, so a person has to see to that line first.
 */
function openToChange(file: string): ExperienceLedger {
  const ledger = openLedger(file);
  if (ledger.cutLine) {
    throw new ValidationError(
      `${leftOut(file, ledger).join('')}\nNothing changed. Complete or delete that line first.`,
    );
  }
  return ledger;
}
const provenanceFile = (file: string): string => `${file}.provenance.json`;

/** How a file of lessons was compiled, kept beside it so that "revoke" repeats it exactly. */
interface Recipe {
  budget: number;
  minSources: number;
  hunches: boolean;
  /** Relative to the folder holding the lessons. */
  inherit?: string;
}
type SavedProvenance = ExperienceProvenance & { compiledWith?: Recipe };

function openCompiled(file: string): CompiledExperience & { provenance: SavedProvenance } {
  const text = open(file, 'lessons');
  const provenance = parseJSON<SavedProvenance>(
    open(provenanceFile(file), 'provenance'),
    provenanceFile(file),
  );
  if (createHash('sha256').update(text).digest('hex') !== provenance.artifactDigest) {
    throw new ValidationError(
      `${file} was changed after ${provenanceFile(file)} was written, so its evidence no longer fits. Compile it again.`,
    );
  }
  const complete =
    provenance.guess > 0 &&
    provenance.lessons.every(({ evidence }) =>
      Object.values(evidence).every(({ decisions }) => Array.isArray(decisions)),
    );
  if (!complete)
    throw new ValidationError(
      `${provenanceFile(file)} lacks part of the evidence. Compile ${file} again from its log.`,
    );
  return {
    artifact: { text, tokens: 0, budget: 0, lessonCount: provenance.lessons.length, full: false },
    provenance,
  };
}

/** What to write for lessons kept at `file`. */
function filesFor(
  file: string,
  { artifact, provenance }: CompiledExperience,
  compiledWith?: Recipe,
): Record<string, string> {
  const saved: SavedProvenance = compiledWith ? { ...provenance, compiledWith } : provenance;
  return { [provenanceFile(file)]: `${JSON.stringify(saved, null, 1)}\n`, [file]: artifact.text };
}

function compileWith(ledger: ExperienceLedger, out: string, recipe: Recipe): CompiledExperience {
  const { inherit, ...options } = recipe;
  const elder = inherit && resolve(dirname(out), inherit);
  return compileExperience(ledger.lived(), {
    ...options,
    revocations: ledger.revocations(),
    ...(elder
      ? {
          inherit: {
            text: open(elder, 'lessons'),
            ...(existsSync(provenanceFile(elder))
              ? { provenance: openCompiled(elder).provenance }
              : {}),
          },
        }
      : {}),
  });
}

/** Sources a name stands for: itself, or if there is none and it ends in *, all that start with it. */
function matching(name: string, sources: Iterable<string>): string[] {
  const known = [...new Set(sources)];
  if (known.includes(name) || !name.endsWith('*')) return known.filter((source) => source === name);
  return known.filter((source) => source.startsWith(name.slice(0, -1)));
}
const sourcesBehind = ({ lessons }: ExperienceProvenance): string[] =>
  lessons.flatMap(({ evidence }) => Object.keys(evidence));

/** "worked 28 of 33 times and was the correction 12 times" */
function inWords(tallies: Iterable<Tally>): string {
  const sum = noEvidence();
  for (const tally of tallies)
    for (const key of ['trials', 'successes', 'corrections'] as const) sum[key] += tally[key];
  const { trials, successes, corrections } = sum;
  return [
    ...(trials > 0 || corrections === 0
      ? [`worked ${Math.round(successes)} of ${count(trials, 'time')}`]
      : []),
    ...(corrections > 0 ? [`was the correction ${count(corrections, 'time')}`] : []),
  ].join(' and ');
}
const line = (lesson: Parameters<typeof renderLesson>[0]): string => renderLesson(lesson).trimEnd();
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
const some = (items: readonly string[], limit: number): string =>
  items.slice(0, limit).join(', ') +
  (items.length > limit ? ` and ${items.length - limit} more` : '');

function disputes({ lessons }: ExperienceProvenance): string[] {
  return lessons.flatMap(({ lesson, evidence, rival }) => {
    if (!rival) return [];
    return [
      `${line(lesson)}\n    ${lesson.action} ${inWords(Object.values(evidence))} (${count(Object.keys(evidence).length, 'source')}); ` +
        `${rival.action} ${inWords([rival])} (${count(rival.sources, 'source')})`,
    ];
  });
}

/** The chance of at most this many successes, if each try works at the given rate. */
function chanceOfSoFew(successes: number, trials: number, rate: number): number {
  let exactly = (1 - rate) ** trials;
  let chance = exactly;
  for (let k = 1; k <= successes; k += 1) {
    exactly *= ((trials - k + 1) / k) * (rate / (1 - rate));
    chance += exactly;
  }
  return chance;
}

/** Lessons that failed under one fact far more often than bad luck explains, given how many facts there are to look at. */
function failures(
  compiled: CompiledExperience,
  decisions: readonly LivedDecision[],
): SuspectedLimit[] {
  const { lessons } = compiled.provenance;
  const facts = new Set(
    decisions.flatMap(({ situation }) =>
      Object.entries(situation).map((fact) => JSON.stringify(fact)),
    ),
  );
  const rates = new Map(
    lessons.map(({ lesson, evidence }) => {
      const { trials, successes } = total(Object.values(evidence));
      // Nothing works every time, however good its record so far.
      return [lesson, trials > 0 ? Math.min(successes / trials, 0.99) : 0];
    }),
  );
  return findSuspectedLimits(compiled, decisions, { minTrials: 8 }).filter(
    ({ lesson, trials, successes }) =>
      successes * 4 <= trials &&
      chanceOfSoFew(successes, trials, rates.get(lesson)!) * facts.size * lessons.length < 0.05,
  );
}

/** What someone should know about lessons that were just compiled. */
function warnings(
  compiled: CompiledExperience,
  ledger: ExperienceLedger,
  inherit?: string,
): string[] {
  const { artifact, provenance } = compiled;
  const disputed = disputes(provenance);
  const failing = failures(compiled, ledger.lived());
  const distrusted = (
    inherit && existsSync(provenanceFile(inherit))
      ? openCompiled(inherit).provenance.revocations
      : []
  )
    .map(({ source }) => source)
    .filter((source) => ledger.sources().some((own) => own.source === source && !own.revoked));
  return [
    ...(artifact.full && artifact.lessonCount > 0
      ? [
          'Some lessons did not fit. A general lesson may be missing its exceptions; raise --budget to keep them.',
        ]
      : []),
    ...(disputed.length > 0
      ? [
          `${count(disputed.length, 'lesson')} disputed: another action worked there too. Stronger and more recent outcomes won; check who is right:`,
          ...disputed.slice(0, 3).map((text) => `  ${text}`),
          ...(disputed.length > 3 ? [`  and ${disputed.length - 3} more; see "explain".`] : []),
        ]
      : []),
    ...(failing.length > 0
      ? [
          `${count(failing.length, 'lesson')} failed almost every time one fact held. Too little is known to make an exception there; record what works, as a correction:`,
          ...failing
            .slice(0, 3)
            .map(
              ({ lesson, unless, trials, successes }) =>
                `  ${line(lesson)}\n    worked only ${Math.round(successes)} of ${trials} times when ${unless.attribute}=${unless.value}`,
            ),
          ...(failing.length > 3 ? [`  and ${failing.length - 3} more; see "dream".`] : []),
        ]
      : []),
    ...(distrusted.length > 0
      ? [
          `${inherit} comes from someone who revoked ${some(distrusted, 5)}. Your log uses that too; revoke it here as well if you agree.`,
        ]
      : []),
    ...(inherit && !existsSync(provenanceFile(inherit))
      ? [
          `${provenanceFile(inherit)} is missing, so inherited lessons cannot be traced to a source or revoked by one.`,
        ]
      : []),
  ];
}

function revokeFrom(file: string, name: string, reason: string): string {
  let compiled: CompiledExperience = openCompiled(file);
  const names = matching(name, sourcesBehind(compiled.provenance));
  if (names.length === 0) {
    const untraced = compiled.provenance.lessons.filter(
      ({ evidence }) => Object.keys(evidence).length === 0,
    ).length;
    return (
      `No lesson in ${file} is known to rest on ${name}. Nothing changed.` +
      (untraced > 0
        ? ` ${count(untraced, 'lesson')} came without evidence, so nobody can tell what they rest on.`
        : '')
    );
  }
  const before = compiled.provenance.lessons;
  for (const source of names) compiled = revokeInherited(compiled, source, reason).compiled;
  replaceFiles(filesFor(file, compiled));
  const left = new Set(compiled.provenance.lessons.map(({ id }) => id));
  const removed = before.filter(({ id }) => !left.has(id));
  const kept = before.filter(
    ({ id, evidence }) => left.has(id) && names.some((source) => Object.hasOwn(evidence, source)),
  );
  return [
    `Revoked ${some(names, 5)} in ${file}. ${count(removed.length, 'lesson')} removed, ${kept.length} kept on other evidence.`,
    ...removed.map(({ lesson }) => `  removed: ${line(lesson)}`),
    'Lessons this source had suppressed cannot be recovered here. For that, recompile from the decision log and pass it on again.',
    'If you compile this file from a log of your own, revoke there too (--log with --out), or the next compile brings it back.',
  ].join('\n');
}

const commands: Record<string, (args: readonly string[]) => string> = {
  record(args) {
    const flags = parseFlags(args, ['log', 'decision']);
    const [log, text] = need(flags, 'log', 'decision');
    const decision = parseJSON<NewLivedDecision>(text, '--decision');
    return changing(log, () => {
      const ledger = existsSync(log) ? openToChange(log) : parseExperienceLedger('');
      const isNew = ledger.observe(decision) > 0;
      if (isNew) replaceFiles({ [log]: ledger.toJSONL() });
      if (ledger.revocations().some(({ source }) => source === decision.source)) {
        return `${isNew ? 'Recorded, but' : 'Nothing changed:'} ${decision.source} is revoked, so it does not count.`;
      }
      if (!isNew) return 'Already recorded; nothing changed.';
      return `Recorded. ${count(ledger.lived().length, 'decision')} in ${log}.`;
    });
  },

  compile(args) {
    const flags = parseFlags(args, ['log', 'out', 'budget', 'inherit', 'min-sources', 'hunches']);
    const [log, out] = need(flags, 'log', 'out');
    const recipe: Recipe = {
      budget: wholeNumber(flags, 'budget', 2048),
      minSources: wholeNumber(flags, 'min-sources', 1),
      hunches: yesOrNo(flags, 'hunches', true),
      ...(flags.inherit
        ? { inherit: relative(dirname(resolve(out)), resolve(flags.inherit)) }
        : {}),
    };
    const { compiled, ledger } = changing(out, () => {
      const current = openLedger(log);
      checkOutput(out, [log, flags.inherit], isLessons);
      checkOutput(provenanceFile(out), [log, flags.inherit], isProvenance);
      const result = compileWith(current, out, recipe);
      replaceFiles(filesFor(out, result, recipe));
      return { compiled: result, ledger: current };
    });
    const decisions = count(ledger.lived().length, 'decision');
    const { lessonCount, tokens, budget, full } = compiled.artifact;
    const nothing = full
      ? `No lesson fits in ${count(budget, 'token')}, so ${out} is empty. Raise --budget.`
      : `${decisions} taught nothing reliable yet, so ${out} is empty. A lesson needs about 10 decisions that agree, and others that went differently to compare them with.` +
        (recipe.minSources > 1
          ? ` With --min-sources ${recipe.minSources}, they must also come from that many sources.`
          : '') +
        (recipe.hunches ? '' : ' With --hunches no, it needs 30.');
    return [
      ...(lessonCount === 0
        ? [nothing]
        : [
            `${decisions} became ${count(lessonCount, 'lesson')} in at most ${tokens} of ${budget} tokens. Wrote ${out}.`,
            ...warnings(compiled, ledger, flags.inherit),
          ]),
      ...retellings(ledger, recipe.minSources),
      ...leftOut(log, ledger),
    ].join('\n');
  },

  decide(args) {
    const flags = parseFlags(args, ['from', 'situation']);
    const [from, situation] = need(flags, 'from', 'situation');
    const reader = readExperience(open(from, 'lessons'));
    const decision = reader.decide(parseSituation(situation));
    if (decision.lessonIndex === null) return 'No lesson applies. Use your own judgment.';
    const { action, tentative, lessonIndex } = decision;
    return `${action}${tentative ? ' (weak evidence)' : ''}\nbecause: ${line(reader.lessons[lessonIndex])}`;
  },

  explain(args) {
    const flags = parseFlags(args, ['from', 'situation']);
    const [from] = need(flags, 'from');
    const { artifact, provenance } = openCompiled(from);
    let entries = provenance.lessons;
    if (flags.situation) {
      const { lessonIndex } = readExperience(artifact.text).decide(parseSituation(flags.situation));
      if (lessonIndex === null) return 'No lesson applies there.';
      entries = [entries[lessonIndex]];
    }
    if (entries.length === 0) return 'No lessons.';
    return entries
      .map(({ lesson, evidence, alternatives, rival, effect, silentWhen, counterexamples }) => {
        const sources = Object.keys(evidence);
        const points = (value: number): string => (value * 100).toFixed(2);
        return [
          line(lesson),
          ...(sources.length > 0
            ? [
                `  ${inWords(Object.values(evidence))}${alternatives.trials > 0 ? `; anything else ${inWords([alternatives])}` : ''}`,
                ...(effect.high !== effect.low
                  ? [
                      `  adds about ${points(effect.mean)} right decisions per 100 (95% range ${points(effect.low)} to ${points(effect.high)})`,
                    ]
                  : []),
                `  learned from ${count(sources.length, 'source')}: ${some(sources, 5)}`,
              ]
            : ['  inherited without its evidence, and not yet tried here']),
          ...(rival
            ? [
                `  disputed: ${rival.action} ${inWords([rival])}, says ${count(rival.sources, 'source')}`,
              ]
            : []),
          ...(silentWhen.length > 0
            ? [`  gives way to ${count(silentWhen.length, 'more specific lesson')}`]
            : []),
          ...(counterexamples.length > 0
            ? [
                `  failed in: ${some(
                  counterexamples.map(({ id }) => id),
                  5,
                )}`,
              ]
            : []),
        ].join('\n');
      })
      .join('\n\n');
  },

  dream(args) {
    const flags = parseFlags(args, ['log', 'from']);
    const [log, from] = need(flags, 'log', 'from');
    const ledger = openLedger(log);
    const decisions = ledger.lived();
    const compiled = openCompiled(from);
    const dreams = dreamOfConflicts(compiled, decisions, { limit: 11 });
    const limits = findSuspectedLimits(compiled, decisions);
    return [
      'Imagined situations. None of this is evidence; it is what to try or ask about next.',
      '',
      dreams.length > 0
        ? 'Lessons that disagree where almost nothing has been lived:'
        : 'No untested disagreements between lessons.',
      ...dreams
        .slice(0, 10)
        .map(
          ({ question, livedSupport }) => `  ${question} (lived ${count(livedSupport, 'time')})`,
        ),
      ...(dreams.length > 10 ? ['  There are more. These matter most.'] : []),
      '',
      limits.length > 0
        ? 'Lessons that may not hold everywhere:'
        : 'No lesson shows a suspicious pattern of failure.',
      ...limits
        .slice(0, 10)
        .map(
          ({ lesson, unless, trials, successes }) =>
            `  ${line(lesson)}\n    worked only ${Math.round(successes)} of ${trials} times when ${unless.attribute}=${unless.value}`,
        ),
      ...(limits.length > 10 ? [`  and ${limits.length - 10} more.`] : []),
      ...leftOut(log, ledger),
    ].join('\n');
  },

  sources(args) {
    const [log] = need(parseFlags(args, ['log']), 'log');
    const ledger = openLedger(log);
    const lines = ledger
      .sources()
      .map(
        ({ source, decisions, revoked }) =>
          `${source}  ${count(decisions, 'decision')}${revoked ? '  revoked' : ''}`,
      );
    return [
      ...(lines.length > 0 ? lines : ['No decisions recorded.']),
      ...leftOut(log, ledger),
    ].join('\n');
  },

  revoke(args) {
    const flags = parseFlags(args, ['log', 'out', 'from', 'source', 'reason']);
    const [name, reason] = need(flags, 'source', 'reason');
    if (flags.from) {
      if (flags.log || flags.out)
        throw new ValidationError('Use either --from, or --log with an optional --out.');
      return changing(flags.from, () => revokeFrom(flags.from, name, reason));
    }
    const [log] = need(flags, 'log');
    const { out } = flags;
    if (out && existsSync(out) && existsSync(log) && realPath(out) === realPath(log)) {
      throw new ValidationError(`--out names the log itself. Give the lessons compiled from it.`);
    }
    const change = (): string => {
      const ledger = openToChange(log);
      const previous = out ? openCompiled(out) : null;
      const recipe = previous?.provenance.compiledWith;
      if (previous && !recipe) {
        throw new ValidationError(
          `${provenanceFile(out)} does not say how ${out} was compiled. Revoke without --out, then compile again.`,
        );
      }
      // An inherited source is not in this log, but can be revoked here all the same.
      const names = matching(name, [
        ...ledger.sources().map(({ source }) => source),
        ...(previous ? sourcesBehind(previous.provenance) : []),
      ]);
      if (names.length === 0) {
        throw new ValidationError(
          `${log} has no source named ${name}. Run "sources" to list them.${out ? '' : ' If a lesson was inherited from it, add --out <lessons>.'}`,
        );
      }
      const removed = names.reduce((sum, source) => sum + ledger.revoke(source, reason), 0);
      const summary = `Revoked ${some(names, 5)}: ${count(removed, 'decision')} no longer count.`;
      if (!previous || !recipe) {
        replaceFiles({ [log]: ledger.toJSONL() });
        return `${summary} Compile again to update the lessons.`;
      }
      const compiled = compileWith(ledger, out, recipe);
      replaceFiles({ [log]: ledger.toJSONL(), ...filesFor(out, compiled, recipe) });
      const before = readExperience(previous.artifact.text).lessons;
      const now = new Set(compiled.provenance.lessons.map(({ id }) => id));
      const old = new Set(before.map(lessonId));
      return [
        `${summary} Recompiled ${out}.`,
        ...before
          .filter((lesson) => !now.has(lessonId(lesson)))
          .map((lesson) => `  gone: ${line(lesson)}`),
        ...compiled.provenance.lessons
          .filter(({ id }) => !old.has(id))
          .map(({ lesson }) => `  new:  ${line(lesson)}`),
        ...warnings(compiled, ledger, recipe.inherit && resolve(dirname(out), recipe.inherit)),
        ...retellings(ledger, recipe.minSources),
      ].join('\n');
    };
    return changing(log, () => (out ? changing(out, change) : change()));
  },

  merge(args) {
    const [log, other] = need(parseFlags(args, ['log', 'other']), 'log', 'other');
    return changing(log, () => {
      const ledger = openToChange(log);
      const before = ledger.lived().length;
      const known = new Set(ledger.revocations().map(({ source }) => source));
      ledger.merge(openToChange(other));
      replaceFiles({ [log]: ledger.toJSONL() });
      const revoked = ledger
        .revocations()
        .map(({ source }) => source)
        .filter((source) => !known.has(source));
      return (
        `${log} went from ${before} to ${count(ledger.lived().length, 'decision')}. Decisions in both were counted once.` +
        (revoked.length > 0
          ? ` ${other} had revoked ${some(revoked, 5)}, so that no longer counts here either.`
          : '')
      );
    });
  },

  trim(args) {
    const flags = parseFlags(args, ['log', 'keep', 'out']);
    const [log, , out] = need(flags, 'log', 'keep', 'out');
    const keep = wholeNumber(flags, 'keep', 1);
    const ledger = openToChange(log);
    checkOutput(out, [log], (text) => text.trim() === '');
    const decisions = ledger.lived();
    const smaller = parseExperienceLedger('');
    smaller.observe(selectEssential(decisions, keep));
    for (const { source, reason, at } of ledger.revocations()) smaller.revoke(source, reason, at);
    replaceFiles({ [out]: smaller.toJSONL() });
    return `Kept ${smaller.lived().length} of ${count(decisions.length, 'decision')} in ${out}: corrected mistakes first, then the newest. ${log} is unchanged.`;
  },
};

/** Runs one `memory-layer experience` command and returns what to print. */
export function runExperienceCommand(args: readonly string[]): string {
  const [name, ...rest] = args;
  if (!name || name === '--help' || name === '-h' || rest.includes('--help'))
    return EXPERIENCE_HELP.trim();
  if (!Object.hasOwn(commands, name)) {
    throw new ValidationError(
      `Unknown command: experience ${name}. Expected ${Object.keys(commands).join(', ')}.`,
    );
  }
  return commands[name](rest);
}
