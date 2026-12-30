import { describe, expect, it } from 'vitest';
import { claimsOf, readStatement } from '../core/claims/statements.js';
import { APART, WHOLE } from './fixtures/compound-sentences.js';

const linesOf = (text: string): string[] => text.trim().split('\n');
const partsOf = (sentence: string) => claimsOf(readStatement(sentence)).map(({ text }) => text);
const apart = linesOf(APART).map((line) => ({
  sentence: line.replace(/[{}]/g, ''),
  parts: line.split(/\{[^}]*\}/),
}));

describe('a fact says one thing', () => {
  it('R19: takes a sentence apart where each part can be read alone', () => {
    const missed = apart.filter(({ sentence }) => partsOf(sentence).length === 1);
    // A sentence left whole loses nothing, it only says two things at once.
    expect(missed.length / apart.length).toBeLessThanOrEqual(0.07);
    for (const { sentence, parts } of apart.filter((one) => !missed.includes(one)))
      expect(partsOf(sentence)).toEqual(parts);
  });

  it.each(Object.entries(WHOLE))(
    'leaves a sentence whole that is held together by %s',
    (_, all) => {
      for (const sentence of linesOf(all)) expect(partsOf(sentence)).toEqual([sentence]);
    },
  );

  it('distinguishes a report that someone needs from a speaker reporting something', () => {
    for (const group of ['inspectors', 'auditors', 'engineers']) {
      for (const verb of ['need', 'expect', 'require']) {
        expect(readStatement(`The ${group} ${verb} a report in May.`).stance).toBe('asserted');
      }
      expect(readStatement(`The ${group} report that the gate is shut.`).stance).toBe('attributed');
    }
  });

  it('keeps a shared time, place or condition with both clauses', () => {
    const prefixes = [
      'On Mondays', 'In summer', 'At night', 'In production', 'During exams', 'On weekends',
      'In March', 'After lunch', 'In Berlin', 'For Acme', 'With guests', 'On staging',
      'In 2027', 'Next week', 'Every Friday', 'Most days', 'In the evening', 'Since May', 'From June',
    ];
    const clauses = [
      ['Team A works from home', 'Team B works from the office'],
      ['Team A handles support', 'Team B handles sales'],
      ['Redis is the cache', 'Kafka is the queue'],
      ['The lab opens', 'the office closes'],
      ['the office opens at ten', 'the canteen closes at two'],
      ['the team takes the train', 'the band takes the bus'],
    ];
    for (const prefix of prefixes) {
      for (const pair of clauses) {
        for (const joint of [' and ', ', and ']) {
          const sentence = prefix + ' ' + pair.join(joint) + '.';
          expect(partsOf(sentence)).toEqual([sentence]);
        }
      }
    }
  });

  it('gives each part its own place, stance and claim', () => {
    const text = 'Noted. The lead for Search is not Dana; the lead for Billing is Theo.';
    const [first, second] = claimsOf({
      ...readStatement(text.slice(7)),
      start: 7,
      end: text.length,
    });
    expect(text.slice(first.start, first.end)).toBe('The lead for Search is not Dana');
    expect(text.slice(second.start, second.end)).toBe('the lead for Billing is Theo.');
    expect([first.stance, second.stance]).toEqual(['denied', 'asserted']);
    expect(second.claim).toMatchObject({ subject: 'billing', attribute: 'lead', value: 'theo' });
  });
});
