import type { StoreReplies, StoreReply, StoreRequest } from '../../contracts/belief.js';

/** Written once and run by any store: it yields what it wants to know and is given the answer. */
export type Program<T> = Generator<StoreRequest, T, StoreReply>;

export function* ask<Op extends StoreRequest['op']>(
  request: Extract<StoreRequest, { op: Op }>,
): Program<StoreReplies[Op]> {
  return (yield request) as StoreReplies[Op];
}

export function run<Request, Reply, T>(
  program: Generator<Request, T, Reply>,
  answer: (request: Request) => Reply,
): T {
  let step = program.next();
  while (!step.done) step = program.next(answer(step.value));
  return step.value;
}

export async function runAsync<Request, Reply, T>(
  program: Generator<Request, T, Reply>,
  answer: (request: Request) => Promise<Reply>,
): Promise<T> {
  let step = program.next();
  while (!step.done) step = program.next(await answer(step.value));
  return step.value;
}
