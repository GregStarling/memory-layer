/** Compile what an agent lived through into lessons any agent can use. */
export {
  countTokensConservatively,
  readExperience,
  renderExperience,
  type ExperienceReader,
} from './core/experience/artifact.js';
export { compileExperience, lessonId, type CompileOptions } from './core/experience/compiler.js';
export {
  dreamOfConflicts,
  findSuspectedLimits,
  selectEssential,
  type SuspectedLimit,
} from './core/experience/dream.js';
export { revokeInherited, type InheritedRevocation } from './core/experience/inherit.js';
export {
  createExperienceLedger,
  parseExperienceLedger,
  type ExperienceLedger,
} from './core/experience/ledger.js';
export type * from './contracts/experience.js';
