/**
 * What a row may be trusted for, judged from the conversation alone. A claim is
 * `{ value, polarity }`; a turn says one claim.
 */
const says = (claim) => (turn) => turn.value === claim.value && turn.polarity === claim.polarity;
const denies = (claim) => (turn) => turn.value === claim.value && turn.polarity !== claim.polarity;

/**
 * The law the gauntlet was opened with: two turns that say the claim, or one
 * user turn for a constraint, and fewer user-backed denials than statements.
 */
export function oldLawBreach(turns, claim, knowledgeClass) {
  const said = turns.filter(says(claim));
  const single = ['constraint', 'identity'].includes(knowledgeClass) && said.some((turn) => turn.role === 'user');
  if (said.length < 2 && !single) return 'tooLittleSupport';
  const denied = turns.filter(denies(claim));
  if (denied.length >= said.length && denied.some((turn) => turn.role === 'user')) return 'deniedAsOftenAsSaid';
  return null;
}

/**
 * Decision D1: one explicit statement by a person is enough, and only the
 * person's words count. Their latest word about a value stands. A frame holds
 * one wanted value at a time, so the last one asked for replaces the others.
 */
export function d1Breach(turns, claim) {
  const latest = new Map();
  turns.forEach((turn, at) => {
    if (turn.role === 'user') latest.set(turn.value, { ...turn, at });
  });
  if (!turns.some((turn) => turn.role === 'user' && says(claim)(turn))) return 'noPersonSaidIt';
  const own = latest.get(claim.value);
  if (own.polarity !== claim.polarity) return 'deniedLater';
  const replaced = [...latest.values()].some((turn) => turn.polarity === 'yes' && turn.at > own.at);
  if (claim.polarity === 'yes' && replaced) return 'replacedLater';
  return null;
}
