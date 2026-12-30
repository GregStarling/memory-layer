import type { Ref } from './belief.js';
import type { ContextContractReference } from './context-contract.js';
import type { ActorRef, ContextViewPolicy } from './coordination.js';

/** An answer memory gave under a label, and what it would say now. @experimental */
export interface Callback {
  label: string;
  question: string;
  /** Null when memory could not tell. */
  said: string | null;
  now: string | null;
  /**
   * What says so now, or what no longer stands. If nothing says it in these words, it is the latest
   * news. Null if it is no fact and no statement, but a work item or a playbook for example.
   */
  because: { kind: 'new' | 'corrected' | 'expired' | 'superseded' | 'restored'; ref: Ref } | null;
}

/** Who asks, as `getContext` was told. An answer that somebody else asked for is not found. @experimental */
export interface CallbackReader {
  view?: ContextViewPolicy;
  viewer?: ActorRef;
  contract?: ContextContractReference;
}

/**
 * `memory.callbacks`: memory says so when an answer changed that `getContext(question, { keep })`
 * gave. It only tells. Whether what was decided on the old answer still holds is for others to say.
 * @experimental
 */
export interface Callbacks {
  /**
   * The kept answers that are different now, until they are closed or kept again. A question is
   * asked again only once the prompt for it has changed, or a date in it has passed. One call looks
   * at 100 answers at most, and the next goes on with those that waited longest. It fails only if
   * none of them could be asked and there is nothing to tell. The others that failed are logged.
   */
  pending(reader?: CallbackReader): Promise<Callback[]>;
  close(label: string, reader?: CallbackReader): Promise<void>;
  /** Asks the kept question again. Null when the answer is still the same, if in other words. */
  recheck(label: string, reader?: CallbackReader): Promise<Callback | null>;
}
