/** The words of a text, lowercased: runs of letters and digits of any script, marks included. */
export function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
}

/** Scripts that write no space between words. */
const UNSPACED =
  '\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}';
const UNSPACED_START = new RegExp(`^[${UNSPACED}]`, 'u');
const RUNS = new RegExp(`[${UNSPACED}]+|[^${UNSPACED}]+`, 'gu');

const withoutAccents = (word: string): string =>
  word
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC');

/** "東京都" becomes "東京" and "京都"; a single character stays as it is. */
function pairsOf(run: string): string[] {
  const characters = [...run];
  if (characters.length < 3) return [run];
  return characters.slice(1).map((character, i) => characters[i] + character);
}

const ASCII = /^[\x00-\x7f]*$/;

/**
 * What word search compares, for stored texts and for questions alike: words of any script
 * without their accents. Where no spaces show the words, every two neighbouring characters
 * stand for one, so a single character is only found where it stands alone.
 */
export function tokenizeSearch(text: string): string[] {
  // Most text needs none of this, and a search reads all of it.
  if (ASCII.test(text)) return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return wordsOf(text)
    .flatMap((word) => withoutAccents(word).match(RUNS)!)
    .flatMap((run) => (UNSPACED_START.test(run) ? pairsOf(run) : run));
}

/**
 * The words that search engines commonly leave out of English queries, the pieces
 * that contractions fall into ("don't" is indexed as "don" and "t"), and the words
 * that only ask ("remind me", "tell me", "right now").
 */
const STOP_WORDS = new Set(
  `i me my myself we our ours ourselves you your yours yourself yourselves he him his himself she her hers herself it its itself
  they them their theirs themselves what which who whom whose this that these those am is are was were be been being have has had
  having do does did doing a an the and but if or because as until while of at by for with about against between into through
  during before after above below to from up down in out on off over under again further then once here there when where why how
  all any both each few more most other some such no nor not only own same so than too very can could will would shall should may
  might must just now also still yet let us
  s t d m ll re ve don didn doesn isn aren wasn weren hasn haven hadn won wouldn shouldn couldn cannot
  remind tell show give know remember please currently current right thing things something anything`.split(
    /\s+/,
  ),
);

export function isStopWord(word: string): boolean {
  return STOP_WORDS.has(word);
}

/** A short word that lost its last "e": "cod" from "coding", "mov" from "moved". */
const LOST_ITS_E = /^[^aeiou]*[aeiouy][^aeiouwxy]$/;

/** The word without its English endings: "databases" and "database", "stored" and "stores". */
export function stemOf(word: string): string {
  const stem = withoutEnding(word);
  return stem === word ? word : stemOf(stem);
}

function withoutEnding(word: string): string {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  let stem = word;
  if (/ie[sd]$/.test(stem) && stem.length > 4) stem = `${stem.slice(0, -3)}y`;
  else if (/(?:ss|x|z|ch|sh)es$/.test(stem)) stem = stem.slice(0, -2);
  else if (/[^siu]s$/.test(stem)) stem = stem.slice(0, -1);
  const cut = stem.replace(/(?:ing|ed)$/, '');
  if (cut !== stem && (cut.length > 2 ? /[aeiouy]/ : /^[aeiou][^aeiou]$/).test(cut)) {
    if (/([^aeiouylsz])\1$/.test(cut)) stem = cut.slice(0, -1);
    else stem = LOST_ITS_E.test(cut) ? `${cut}e` : cut;
  }
  return stem.length > 5 ? stem.replace(/e$/, '') : stem;
}

/** The spellings an index may hold for a word that `stemOf` treats as the same. */
export function formsOf(word: string): string[] {
  const stem = stemOf(word);
  const root = stem.replace(/e$/, '');
  const last = stem.at(-1) ?? '';
  const forms = ['', 'e', 's', 'es', 'ed', 'ing', `${last}ed`, `${last}ing`].map(
    (ending) => root + ending,
  );
  forms.push(`${word}s`, `${word}es`);
  if (last === 'y') forms.push(`${stem.slice(0, -1)}ies`, `${stem.slice(0, -1)}ied`);
  return [...new Set([word, ...forms.filter((form) => stemOf(form) === stem)])];
}

/**
 * The words that one slip of the finger makes of a word of plain letters, 54 for each letter.
 * What is longer than words are is an identifier or a key, and nobody meant another one.
 */
export function nearMisses(word: string): string[] {
  if (!/^[a-z]{5,15}$/.test(word)) return [];
  const letters = [...'abcdefghijklmnopqrstuvwxyz'];
  return [...word, ''].flatMap((letter, i) => {
    const [before, after] = [word.slice(0, i), word.slice(i + 1)];
    return [
      before + after,
      before + after.slice(0, 1) + letter + after.slice(1),
      ...letters.flatMap((other) => [before + other + after, before + other + letter + after]),
    ];
  });
}

/** The words of a text without its stop words, each with its other forms, as groups to look for. */
export const formsIn = (text: string): string[][] =>
  [...new Set(wordsOf(text))].filter((word) => !isStopWord(word)).map(formsOf);

/** What a text is about: its words without the stop words, each by its stem. */
export const contentStems = (text: string): Set<string> =>
  new Set(
    tokenizeSearch(text)
      .filter((word) => !isStopWord(word))
      .map(stemOf),
  );

/** The groups that a database can look for by itself: some know only the capitals of ASCII. */
export const plain = (groups: string[][]): string[][] =>
  groups.filter((group) => group.every((word) => /^[ -~]+$/.test(word)));

/** A stored item never changes, so its words are taken apart once. */
const wordsRead = new WeakMap<object, Set<string>>();

/** Texts with at least one word of every group, as `findTurnsByWords` finds them. */
export function containing(groups: string[][]): (item: Readonly<{ content: string }>) => boolean {
  const wanted = groups.map((group) =>
    group.map(tokenizeSearch).filter((tokens) => tokens.length > 0),
  );
  if (wanted.length === 0 || wanted.some((group) => group.length === 0)) return () => false;
  // Looking for the letters is much faster than taking a text apart, and rules most texts out.
  const letters = wanted.map((group) => new RegExp(group.map(([first]) => first).join('|'), 'i'));
  return (item) => {
    const { content } = item;
    if (ASCII.test(content) && !letters.every((some) => some.test(content))) return false;
    let words = wordsRead.get(item);
    if (!words) wordsRead.set(item, (words = new Set(tokenizeSearch(content))));
    return wanted.every((group) =>
      group.some((tokens) => tokens.every((token) => words.has(token))),
    );
  };
}
