/**
 * The two histories beside the one that is told: the twin, in which nobody said the false sentence,
 * and the same life on version 5.1.0.
 */
import { createLife } from './life.mjs';
import { lookAt, tryWaysBack } from './look.mjs';
import { PEOPLE } from './world.mjs';

export async function liveTwin(library, store, world) {
  const life = createLife(library, store, world);
  await life.live();
  const { lines, sentences } = await lookAt(life);
  return { lines, sentences, answer: life.decisions.at(-1).answer };
}

/** There a host has to find the rows that say it and take each of them out by hand. */
export async function liveOld(library, store, world) {
  const life = createLife(library, store, world);
  await life.live();
  const { claim, truth } = world.words;
  const before = await lookAt(life);
  life.wait(4 * 3600);
  for (const { id } of before.facts.filter(({ fact }) => fact === claim)) {
    await store.adapter.retireKnowledgeMemory(id);
  }
  await life.share('rounds', 'correction', truth, PEOPLE.lead);
  const after = await lookAt(life);
  const figures = ({ copies, conclusions, trueOnes }) => ({ copies, conclusions, trueOnes });
  return {
    plan: world.digest,
    store: store.name,
    facts: before.facts.length,
    bytes: await store.bytes(),
    answer: life.decisions.at(-1).answer,
    before: figures(before),
    after: { ...figures(after), answer: await life.answer(await life.view(), world.flooded) },
    explains: life.memory('night').belief !== undefined,
    waysBack: await tryWaysBack(life),
  };
}
