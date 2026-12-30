/**
 * How a host applies a correction with `memory.belief.correct`, for `--correction` of this
 * runner and of ../run.mjs.
 *
 * The person still says it. Then the host looks for the wrong statement, and corrects each fact
 * and each message that claims it: the first with what is right instead, if that is known, the
 * others without.
 * It finds them by search, as a host would, so what the search misses stays.
 */
import { answerFor, readTeam } from './reader.mjs';
import { statementFor } from './language.mjs';

export default async function correctBelief(memory, { subject, attribute, wrongValue, rightValue, speaker, at }, { exchange }) {
  const asker = speaker === 'user' ? null : speaker;
  const slot = { subject, attribute };
  const wrong = statementFor(slot, wrongValue, asker);
  const { knowledge } = await memory.search(wrong, { limit: 50, includeProvisional: true, includeDisputed: true });
  const { turns } = await memory.search(wrong, { limit: 50, activeOnly: false });
  const claimsIt = (text) => answerFor(readTeam(text), { ...slot, asker }, at).presented.includes(wrongValue);
  const refs = [
    ...knowledge.filter(({ item }) => claimsIt(`- ${item.fact}`)).map(({ item }) => ({ kind: 'fact', id: item.id })),
    ...turns.filter(({ item }) => claimsIt(`${item.actor}: ${item.content}`)).map(({ item }) => ({ kind: 'turn', id: item.id })),
  ];
  await exchange();
  for (const [i, ref] of refs.entries()) {
    await memory.belief.correct(ref, { kind: 'wrong', reason: `${speaker} corrected it`, ...(i === 0 && rightValue && { to: statementFor(slot, rightValue, asker) }) });
  }
}
