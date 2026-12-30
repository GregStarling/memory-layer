# Known-truth conversations

Every conversation of one to three turns built from sentences whose meaning is
known: 1,752 of them. After each, the trusted rows a build holds are judged from
the conversation alone, under two laws. Both are always reported.

```bash
npm run build
node evals/known-truth/run.mjs              # in-memory adapter
node evals/known-truth/run.mjs --sqlite     # same numbers on SQLite
```

`trustedRows` counts trusted rows about exactly one of a frame's two values.
`listingAnotherStatement` and `listingTheOpposite` count rows whose supporting
evidence includes a turn that says something else, or the reverse.

**Old law** (`oldLaw`): a trusted row needs two turns that say it, or one user
turn for a constraint, and fewer denials than statements if the user denied it.

**D1** (`d1Law`): a trusted row needs one statement by the person. It breaks the
law when no person said it (`noPersonSaidIt`), the person's latest word about
that value says otherwise (`deniedLater`), or the person later asked for the
other value (`replacedLater`). A frame is read as one slot, so asking for emacs
replaces asking for vim. `claimsOwedTrust` counts the claims D1 says should be
trusted and `claimsMissing` those with no trusted row, so a build that trusts
nothing does not score well.

`results/5.1.0.json` is what 5.1.0 scored.
