import { associationReads, associationWrites } from './associations.js';
import { compactionReads, compactionWrites } from './compaction.js';
import { coordinationReads, coordinationWrites } from './coordination.js';
import { documentReads, documentWrites } from '../records/documents.js';
import { eventReads, eventWrites, watermarkWrites } from '../records/events.js';
import { governanceReads, governanceWrites, settingWrites } from './governance.js';
import {
  knowledgeReads,
  knowledgeWrites,
  unloggedKnowledgeWrites,
} from '../records/knowledge.js';
import { playbookReads, playbookWrites } from '../records/playbooks.js';
import { summaryReads, summaryWrites } from '../records/summaries.js';
import { turnReads, turnWrites } from '../records/turns.js';

/** What every store does in the same way, whatever its tables are made of. */
export const READS = {
  ...turnReads,
  ...summaryReads,
  ...knowledgeReads,
  ...coordinationReads,
  ...governanceReads,
  ...playbookReads,
  ...associationReads,
  ...documentReads,
  ...compactionReads,
  ...eventReads,
};
export const WRITES = {
  ...turnWrites,
  ...summaryWrites,
  ...knowledgeWrites,
  ...coordinationWrites,
  ...governanceWrites,
  ...playbookWrites,
  ...associationWrites,
  ...documentWrites,
  ...eventWrites,
};
/** Writes to tables that are unlogged. What these say is no knowledge. */
export const UNLOGGED_WRITES = {
  ...settingWrites,
  ...compactionWrites,
  ...unloggedKnowledgeWrites,
  ...watermarkWrites,
};
export { FACTS } from '../records/facts.js';
export { ASSOCIATIONS } from './associations.js';
export { HANDOFFS, PAST_CLAIMS, WORK_ITEMS } from './coordination.js';
export { eventRow, EVENTS, readWatermark, WATERMARKS } from '../records/events.js';
export {
  factsBy,
  insertFacts,
  knowledgeWrites,
  patchFacts,
  retireFact,
  shownTo,
} from '../records/knowledge.js';
export { PLAYBOOKS, rankPlaybooks } from '../records/playbooks.js';
export { find, methodsOf } from './port.js';
export type { Operation, Table, TableRequest, Where } from './port.js';
export { SUMMARIES } from '../records/summaries.js';
export { TURNS } from '../records/turns.js';
