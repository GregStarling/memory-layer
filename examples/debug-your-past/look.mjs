/** What memory holds as current, as lines that two histories can be compared by. */

/** A sentence that says of itself that it no longer holds does not count as saying it. */
const isMarked = (text) => /\b(basis corrected|withdrawn|corrected)\b/i.test(text);
/** What is left where a sentence was taken out. */
const isMarkAlone = (text) => /^\[[^\]]*\b(withdrawn|corrected)\b[^\]]*\]\.?$/i.test(text.trim());
const sentencesOf = (text) => text.split(/\n|(?<=[.!?])\s+/).filter((sentence) => sentence.trim());

export async function lookAt(life) {
  const { words, falls } = life.world;
  const isClaim = (text) => text.includes(words.claim.slice(0, -1));
  const facts = await life.facts();
  const sentences = (await life.writings()).flatMap(({ kind, agent, row, text }) => {
    // What people wrote stays as it is, with a mark on the whole of it.
    const isMarkedWhole =
      (kind === 'work item' || kind === 'handoff') && isMarked(JSON.stringify(row));
    return isMarkedWhole ? [] : sentencesOf(text).map((sentence) => ({ kind, agent, sentence }));
  });
  const stillSaid = sentences.filter(({ sentence }) => isClaim(sentence) && !isMarked(sentence));
  const perKind = {};
  for (const { kind } of stillSaid) perKind[kind] = (perKind[kind] ?? 0) + 1;
  return {
    facts,
    /** Every current fact, but for the corrected sentence, which only one of two histories has. */
    lines: facts
      .filter(({ fact }) => fact !== words.truth)
      .map((row) => `${row.system_id} | ${row.fact}`)
      .sort(),
    /** Every other sentence. Those that say the claim are counted in `stillSaid`. */
    sentences: [
      ...new Set(
        sentences
          .filter(({ sentence }) => !isClaim(sentence) && !isMarkAlone(sentence))
          .map(({ kind, agent, sentence }) => `${agent} | ${kind} | ${sentence}`),
      ),
    ].sort(),
    copies: facts.filter(({ fact }) => isClaim(fact)).length,
    conclusions: facts.filter(({ fact }) => falls.has(fact)).length,
    trueOnes: facts.filter(({ fact }) => life.world.stays.has(fact)).length,
    /** Summaries, playbooks, work items and handoffs that say it without a mark. */
    stillSaid: perKind,
  };
}

/** The lines that only one of two sorted lists has. */
export function difference(ours, theirs) {
  const [a, b] = [new Map(), new Map()];
  for (const [list, counts] of [
    [ours, a],
    [theirs, b],
  ]) {
    for (const line of list) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const more = (x, y) => [...x].filter(([line, n]) => n > (y.get(line) ?? 0)).map(([line]) => line);
  return { added: more(a, b), lost: more(b, a) };
}

/**
 * Tries each way back, and counts what says the claim or rests on it that was not there before, and
 * the true conclusions that are gone after it.
 */
export async function tryWaysBack(life) {
  const tried = [];
  let before = await lookAt(life);
  for (const [way, take] of Object.entries(life.ways())) {
    life.wait(3600);
    await take();
    const after = await lookAt(life);
    const back = after.copies + after.conclusions - before.copies - before.conclusions;
    const answer = await life.answer(await life.view(), life.world.flooded);
    tried.push({ way, at: life.now(), back, answer, lost: before.trueOnes - after.trueOnes });
    before = after;
  }
  return tried;
}
