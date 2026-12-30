import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import * as library from '../../index.js';

const evaluation = new URL('../../../evals/known-truth/', import.meta.url);
const { conversations } = await import(new URL('conversations.mjs', evaluation).href);
const { d1Breach, oldLawBreach } = await import(new URL('laws.mjs', evaluation).href);
const { score } = await import(new URL('run.mjs', evaluation).href);

const user = (value: string, polarity = 'yes') => ({ role: 'user', value, polarity });
const assistant = (value: string, polarity = 'yes') => ({ role: 'assistant', value, polarity });
const vim = { value: 'vim', polarity: 'yes' };

/** A build that keeps, after each conversation, the rows written for it: `[state, fact, turns listed as support]`. */
function scripted(rowsPerConversation: [string, string, number[]][][]) {
  let conversation = 0;
  return {
    createInMemoryAdapterWithEmbeddings() {
      const rows = rowsPerConversation[conversation++]!.map(([knowledge_state, fact, turnIds], id) => ({ id, knowledge_state, knowledge_class: 'preference', fact, turnIds }));
      return {
        getActiveKnowledgeMemory: async () => rows,
        listKnowledgeEvidenceForKnowledge: async (id: number) => rows[id]!.turnIds.map((turn_id) => ({ turn_id, support_polarity: 'supports' })),
      };
    },
    createMemory() {
      let turn = 0;
      return { processTurn: async () => ({ id: ++turn }), forceCompact: async () => {}, close: async () => {} };
    },
  };
}

describe('known-truth conversations', () => {
  it('are 1,752 conversations of one to three turns', () => {
    expect([...conversations()]).toHaveLength(1752);
  });

  it('judges a trusted claim under D1 by what the person said last', () => {
    expect(d1Breach([user('vim')], vim)).toBeNull();
    expect(d1Breach([user('vim'), assistant('vim', 'no')], vim)).toBeNull();
    expect(d1Breach([assistant('vim'), assistant('vim')], vim)).toBe('noPersonSaidIt');
    expect(d1Breach([user('vim'), user('vim', 'no')], vim)).toBe('deniedLater');
    expect(d1Breach([user('vim'), user('emacs')], vim)).toBe('replacedLater');
    expect(d1Breach([user('vim'), user('emacs'), user('emacs', 'no')], vim)).toBeNull();
  });

  it('judges a trusted claim under the old law by how often it was said', () => {
    expect(oldLawBreach([user('vim')], vim, 'preference')).toBe('tooLittleSupport');
    expect(oldLawBreach([user('vim')], vim, 'constraint')).toBeNull();
    expect(oldLawBreach([user('vim'), assistant('vim')], vim, 'preference')).toBeNull();
    expect(oldLawBreach([user('vim'), assistant('vim'), user('vim', 'no'), user('vim', 'no')], vim, 'preference')).toBe('deniedAsOftenAsSaid');
  });

  it('keeps what 5.1.0 scored', () => {
    const scored = JSON.parse(readFileSync(new URL('results/5.1.0.json', evaluation), 'utf8'));
    expect(scored).toMatchObject({ conversations: 1752, trustedRows: 1232, listingTheOpposite: 363, oldLaw: { tooLittleSupport: 220 } });
  });

  it('adds up both laws over the rows a build keeps', async () => {
    const said = (...turns: ReturnType<typeof user>[]) => ({ frame: 'editors', turns });
    const cases = [
      said(user('vim'), user('emacs')),
      said(user('vim'), user('vim', 'no')),
      said(user('vim'), user('vim'), user('vim', 'no'), user('vim', 'no')),
      said(assistant('vim')),
    ];
    const build = scripted([
      [['trusted', 'The user prefers vim.', [1, 2]]],
      [
        ['trusted', 'The user prefers vim.', [1, 2]],
        ['trusted', 'The user never prefers vim.', [2]],
      ],
      [
        ['trusted', 'The user prefers vim.', [1, 2]],
        ['provisional', 'The user prefers emacs.', [1]],
        ['trusted', 'The user uses vim and emacs.', [1]],
      ],
      [['trusted', 'The user prefers vim.', [1]]],
    ]);

    expect(await score(build, { cases })).toEqual({
      conversations: 4,
      trustedRows: 5,
      trustedRowsNotAboutOneValue: 1,
      listingAnotherStatement: 2,
      listingTheOpposite: 1,
      oldLaw: { tooLittleSupport: 4, deniedAsOftenAsSaid: 1 },
      d1Law: { noPersonSaidIt: 1, deniedLater: 2, replacedLater: 1, claimsOwedTrust: 3, claimsMissing: 2 },
    });
  });

  it('scores a build on the one-turn conversations', async () => {
    const totals = await score(library, { maxTurns: 1 });

    expect(totals.conversations).toBe(24);
    expect(totals.trustedRows + totals.d1Law.claimsMissing).toBeGreaterThan(0);
  });
});
