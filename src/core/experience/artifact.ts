import { ValidationError } from '../../contracts/errors.js';
import type { Condition, ExperienceDecision, Lesson, Situation } from '../../contracts/experience.js';

/**
 * The text an agent inherits. One lesson per line, most specific judgment first,
 * so a language model and `readExperience` follow the same rule: the first
 * matching line decides, and no match means the agent is on its own.
 */
export const ARTIFACT_HEADER =
  '# Lessons from experience. The first line whose conditions all hold decides.\n' +
  '# If no line matches, nothing was learned: use your own judgment. "?" = weak evidence.\n';

const PLAIN_WORD = /^[^\s="?#]+$/;

/** Half of a character pair. Saved as it is, a file would hold something else. */
const BROKEN_CHARACTER = /\p{Surrogate}/u;

const word = (text: string): string =>
  PLAIN_WORD.test(text) && !text.startsWith('->') && !BROKEN_CHARACTER.test(text) ? text : JSON.stringify(text);

export function renderLesson(lesson: Lesson): string {
  const when = lesson.when.map(({ attribute, value }) => `${word(attribute)}=${word(value)}`);
  return `${when.length > 0 ? `${when.join(' ')} ` : ''}-> ${word(lesson.action)}${lesson.tentative ? ' ?' : ''}\n`;
}

export function renderExperience(lessons: readonly Lesson[]): string {
  return lessons.length === 0 ? '' : ARTIFACT_HEADER + lessons.map(renderLesson).join('');
}

const TOKEN = /\s*(?:("(?:[^"\\]|\\.)*")|(->)|(=)|(\?)|([^\s="?#]+))/y;

function parseLine(line: string, lineNumber: number): Lesson {
  const fail = (): never => {
    throw new ValidationError(`Artifact line ${lineNumber} is not a lesson: ${line}`);
  };
  const tokens: Array<{ type: 'word' | '->' | '=' | '?'; text: string }> = [];
  TOKEN.lastIndex = 0;
  const source = line.trimEnd();
  while (TOKEN.lastIndex < source.length) {
    const match = TOKEN.exec(source);
    if (!match) return fail();
    if (match[1] !== undefined) tokens.push({ type: 'word', text: JSON.parse(match[1]) as string });
    else if (match[2]) tokens.push({ type: '->', text: '->' });
    else if (match[3]) tokens.push({ type: '=', text: '=' });
    else if (match[4]) tokens.push({ type: '?', text: '?' });
    else tokens.push({ type: 'word', text: match[5] });
  }
  const when: Condition[] = [];
  let index = 0;
  while (tokens[index]?.type === 'word') {
    const [attribute, equals, value] = tokens.slice(index, index + 3);
    if (equals?.type !== '=' || value?.type !== 'word') return fail();
    when.push({ attribute: attribute.text, value: value.text });
    index += 3;
  }
  if (tokens[index]?.type !== '->' || tokens[index + 1]?.type !== 'word') return fail();
  const action = tokens[index + 1].text;
  const tentative = tokens[index + 2]?.type === '?';
  if (tokens.length !== index + 2 + (tentative ? 1 : 0)) return fail();
  return { when, action, tentative };
}

export interface ExperienceReader {
  readonly lessons: readonly Lesson[];
  decide(situation: Situation): ExperienceDecision;
}

const SILENT: ExperienceDecision = Object.freeze({ action: null, lessonIndex: null, tentative: false });

/** Use an artifact. Reads the text and nothing else. */
export function readExperience(text: string): ExperienceReader {
  const lessons: Lesson[] = [];
  text.split('\n').forEach((line, index) => {
    if (line.trim() && !line.startsWith('#')) lessons.push(parseLine(line, index + 1));
  });
  return {
    lessons,
    decide(situation) {
      const lessonIndex = lessons.findIndex((lesson) =>
        lesson.when.every(
          ({ attribute, value }) =>
            Object.hasOwn(situation, attribute) && situation[attribute] === value,
        ),
      );
      if (lessonIndex === -1) return SILENT;
      const { action, tentative } = lessons[lessonIndex];
      return { action, lessonIndex, tentative };
    },
  };
}

/**
 * Token count that errs high, for when the reader's real tokenizer is not at
 * hand. Pass a real one to `compileExperience` when it is.
 */
export function countTokensConservatively(text: string): number {
  let tokens = 0;
  // A single space is part of the word after it; any other blank may cost a token.
  for (const [piece] of text.matchAll(/\p{L}+|\p{N}+| {2,}|[^\S ]|[^\s\p{L}\p{N}]/gu)) {
    if (piece[0] === ' ') tokens += piece.length;
    else tokens += /^[\x20-\x7e]+$/.test(piece) ? Math.ceil(piece.length / 2.5) : Math.max(1, Buffer.byteLength(piece));
  }
  return tokens;
}
