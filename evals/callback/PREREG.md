# Does memory call back when it should?

Written before the first run on a final seed, and not changed afterwards. What came out is in
`final-a.json` and `final-b.json` beside this file. They are of a rule that did not ship: see "The
second run" at the end, which was written before that run.

## What is run

`npm run build && node evals/callback/run.mjs --seeds <seeds> --size quick --out <file>`

One seed is one life of `evals/agent-life` at the size `quick`. The memory is this package's build on
SQLite, with its own recall. The reader of `evals/agent-life` stands in for the host's model. No key
and no network. Every answer that is given is kept, and after each session memory is asked what has
changed.

- Development: seeds 1, 2, 3 and 4.
- Final: seeds 7101 to 7112. Each is run once.

## What is counted

- **Useful notice**: what it says is true now is true in the world of the life at that moment.
- **Found**: of the kept answers that are wrong, and that asking again would put right, the share that
  is put right. A referee asks every wrong one again after each session.
- **Work**: how often a kept answer is asked again, as a share of asking every one after each session.
- Intervals are 95%, from 4,000 draws of whole lives.

## Marks

1. Useful notices: the lower bound is at least 70%, both by notice and by what changed (several
   answers about one change count once).
2. Found: at least 95%.
3. Work: at most 5%.
4. Found is at least 5 points more than with "two shared words" that may ask as often: the lower
   bound of the difference is at least 5 points.

## Rivals

Each asks again at most as many kept answers as memory did, and speaks if the answer is another one.

- newest answers: the ones that were kept last;
- correction lineage: those whose answer a later statement replaces, known without error;
- two shared words: those whose question and answer share two words with something said;
- fixed similarity: those whose question has a cosine of at least 0.18 with something said. Of 0.5,
  0.35, 0.25 and 0.18 this found the most on the development seeds.

Asking everything again is the referee. It finds all by definition, and its work is 100%.

## What follows from a miss

- Mark 1: `memory.callbacks.recheck(label)` ships alone. `pending` and `lookAgain` go, and the
  CHANGELOG says so.
- Marks 2, 3 and 4: the feature ships as it is, and the CHANGELOG says which mark was missed and by
  how much.

## What the development seeds say

| | Useful notices | Found | Work | More than two shared words |
| --- | --- | --- | --- | --- |
| seeds 1 and 2 | 97.8% | 99.1% | 34.1% | 24.1 points |
| seeds 3 and 4 | 98.1% | 97.5% | 35.6% | 25.2 points |

So mark 3 is expected to be missed. Narrower rules for what is asked again kept to it only by finding
86 to 95% of the changes at best, and a change that is not told is worse than a question too many.

## The second run

A review found answers that changed and were never told, because memory asked again only for news that
shared words with the question. "We deploy on Friday" and then "The release goes out Monday" was one.
Now a question is asked again when the prompt for it has changed, whatever changed it. That is
another rule, so it is measured anew.

- Final: seeds 7201 to 7206, each run once. Six lives and not twelve, because one now takes about
  16 minutes. What came out is in `second-a.json` and `second-b.json`.
- What is counted, the marks, the rivals and what follows from a miss stay as they are above. The
  rivals may ask as often as memory does, which is more than before.
- `pending()` looks at 100 kept answers in one call, so it is called until all were looked at.
- Development seeds 1 and 2: 97.8% useful notices, 99.7% found, 24.8 points more than two shared
  words, and 85.7% work. So mark 3 is expected to be missed by far. On the same seeds the first rule
  had 99.1% found and 34.1% work. The lives of `evals/agent-life` nearly always repeat the words of the
  question, so they show little of what the first rule could not see.

## The third run

The second run missed mark 1. Of the notices 91.8% [86.4, 96.9] were useful, but by what changed only
78.9% [66.8, 93.6], where the lower bound has to be 70%. Found: 99.6%, and 28.4 points more than two
shared words. Work: 85.1%.

Looking at the untrue notices is allowed only once, and makes those six seeds development seeds. In
the worst life, 36 of 37 were one question. Its answer had been read from the conversation that was
going on, and memory took the end of the conversation for a change, after every session anew. The
first rule had the same fault and rarely looked there. Now `keep` also asks what the answer is without
that conversation, which costs a second call, and only what is neither of the two is a change. On
seeds 7203 to 7206 that gives 584 useful of 593 notices, and all of the changes.

- Final: seeds 7301 to 7306, each run once, into `third-a.json` and `third-b.json`.
- What is counted, the marks, the rivals and what follows from a miss stay as they are at the top. If
  mark 1 is missed again, `pending` and `lookAgain` go. There is no fourth run.
- Mark 3 is expected to be missed by far, with about 86%.
