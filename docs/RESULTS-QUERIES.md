# Fixed queries and changes in work

This comparison uses the saved ordered IDs and text digests. A difference may be intentional. Every changed or lost result counts as a compatibility regression here. See [the full report](RESULTS.md).

## 1,000 memories

| Fixed query | Result | 5.1.0 | New build |
| --- | --- | --- | --- |
| `after_compaction.context` | Changed | `07077f3ab54f1092` | `ba7e4e821a60cc1c` |
| `after_compaction.search` | Changed | `05b180b6f9d23a62` | `6fa57e4d6bd713c0` |
| `after_learn.context` | Changed | `78f1e2b57b76d76d` | `dbb9655625a618ff` |
| `after_learn.context_rare` | Changed | `7dd895261e37e840` | `63c501e9a7ac37eb` |
| `after_learn.facts_early` | Changed | `39dde50e1fa85317` | `50c497cc2dea673a` |
| `after_learn.facts_now` | Changed | `7286d6c98c75c632` | `ee55a586316881bc` |
| `after_learn.snapshot` | Changed | `8c7ba396b0bdc78d` | `137be05c4b861e3a` |
| `after_maintenance.context` | Changed | `ec882e56c26b5845` | `7d3686b073eb7dc1` |
| `after_maintenance.search` | Changed | `4d9199f7cf0c7576` | `00a4dcfa4e33adc5` |
| `after_turn.context` | Changed | `65dc5f59d718338c` | `396bd4ddb3a565bd` |
| `after_turn.search` | Changed | `b71f88a0bd0ffb44` | `6358579130b21583` |
| `context.hit.0` | Changed | `1622d6478aad69ca` | `7f109bb241fd760f` |
| `context.hit.1` | Changed | `b44e0de8128f0441` | `5f6c2a2a1010e663` |
| `context.hit.2` | Changed | `8840e2bf71021a71` | `3b7ae8857188c718` |
| `context.miss.0` | Changed | `2ac4f1272ae479f4` | `bf6d9be6801b5c7c` |
| `context.rare.0` | Changed | `b673c62cc20a5fcc` | `ef6ef1d6320a23ae` |
| `context_at.mid` | Changed | `3059c9468b8e5b26` | `c59aca6ae599f442` |
| `facts_at.early` | Changed | `a59af09796c7fc43` | `114c4f30217d39de` |
| `facts_at.mid` | Changed | `dfd096ac612784b5` | `9bb7c906d09775cb` |
| `search.hit.0` | Changed | `483deb6da358b8d7` | `958bf85435d34ea4` |
| `search.hit.1` | Changed | `788491eb1c6186ae` | `f4518e248528b129` |
| `search.hit.5` | Changed | `7e00ba4dd340c7d2` | `a3356a55240dadc8` |
| `snapshot.hit.0` | Changed | `d711de8fad0d17f4` | `a40950374ec3ad34` |
| `after_learn.search` | Same | `df4df5328ff20ff2` | `df4df5328ff20ff2` |
| `search.hit.2` | Same | `300edda8e3d4e227` | `300edda8e3d4e227` |
| `search.hit.3` | Same | `45549552be282bcc` | `45549552be282bcc` |
| `search.hit.4` | Same | `0325fda597121de5` | `0325fda597121de5` |
| `search.miss.0` | Same | `41ccf26d16b62788` | `41ccf26d16b62788` |
| `search.miss.1` | Same | `41ccf26d16b62788` | `41ccf26d16b62788` |
| `search.rare.0` | Same | `19abfaea9420a267` | `19abfaea9420a267` |
| `search.rare.1` | Same | `72f1926853e13d78` | `72f1926853e13d78` |
| `search.rare.2` | Same | `13ce0543179dba03` | `13ce0543179dba03` |

## 100,000 memories

| Fixed query | Result | 5.1.0 | New build |
| --- | --- | --- | --- |
| `after_compaction.context` | Changed | `15f8b7af6f223d6a` | `92775d0cba538761` |
| `after_compaction.search` | Changed | `7c4616a27fbe158a` | `6fa57e4d6bd713c0` |
| `after_learn.context` | Changed | `403279b48aeeb876` | `8684dc787891f228` |
| `after_learn.context_rare` | Changed | `d488e1ff36f644b2` | `8eeef4f338ef381f` |
| `after_learn.facts_early` | Changed | `ab8094de99931328` | `cefbd2ecf2a24391` |
| `after_turn.context` | Changed | `39b79d006ce1311b` | `0f175206a7d9848b` |
| `after_turn.search` | Changed | `b7a73d74ee0dedb7` | `cc6613c1513f36c3` |
| `context.hit.0` | Changed | `ffc7872dddd2031b` | `c0c6c29f50f8b746` |
| `context.hit.1` | Changed | `10c7fb0682af3c1d` | `428a69eeec737a5c` |
| `context.hit.2` | Changed | `e44760df55dcd8d0` | `5dcc960d4b3779a9` |
| `context.miss.0` | Changed | `d3bc0c7123ec8750` | `b6366daa4adbd399` |
| `context.rare.0` | Changed | `4bc9f83d44758bcb` | `5d1f1d188e1f504f` |
| `facts_at.early` | Changed | `c5fa68328960763f` | `0f348b78c9797f11` |
| `search.hit.0` | Changed | `af8212163a756cda` | `b1dd051bde80d43f` |
| `search.hit.2` | Changed | `0f7fa6e28c3c4699` | `0b54922727e52ce0` |
| `search.hit.3` | Changed | `a270f86a582b6340` | `7582844fe86c1a58` |
| `search.hit.4` | Changed | `6f6cfae9496118eb` | `25b211575d997455` |
| `after_learn.snapshot` | Neither | `error` | `not run` |
| `snapshot.hit.0` | Neither | `error` | `timeout` |
| `after_learn.facts_now` | New | `error` | `c8a3fe5ca1668066` |
| `after_maintenance.context` | New | `error` | `fe93c425e2cd4945` |
| `after_maintenance.search` | New | `error` | `e99debca84b7f9d2` |
| `context_at.mid` | New | `error` | `7b0d6e5650f80340` |
| `facts_at.mid` | New | `error` | `af4150f9c0ef8f67` |
| `after_learn.search` | Same | `1dbc77a0751f09f0` | `1dbc77a0751f09f0` |
| `search.hit.1` | Same | `ebdbf0aeafece55e` | `ebdbf0aeafece55e` |
| `search.hit.5` | Same | `96b0ec6b8bb4f75b` | `96b0ec6b8bb4f75b` |
| `search.miss.0` | Same | `41ccf26d16b62788` | `41ccf26d16b62788` |
| `search.miss.1` | Same | `41ccf26d16b62788` | `41ccf26d16b62788` |
| `search.rare.0` | Same | `119ef7a112fc87fb` | `119ef7a112fc87fb` |
| `search.rare.1` | Same | `4b199677a990528c` | `4b199677a990528c` |
| `search.rare.2` | Same | `340f25bfebf59ab6` | `340f25bfebf59ab6` |

## 1,000,000 memories

| Fixed query | Result | 5.1.0 | New build |
| --- | --- | --- | --- |
| `after_learn.facts_early` | Lost | `a6353c4ca61f17ec` | `not run` |
| `facts_at.early` | Lost | `fcb6160696dd458a` | `timeout` |
| `after_compaction.context` | Changed | `09cb7ceadade2540` | `da0f20599b2fda80` |
| `after_compaction.search` | Changed | `2bb91ad4a454a608` | `6fa57e4d6bd713c0` |
| `after_learn.context` | Changed | `7c34c8cc7b6fd78b` | `68ab45c65e733458` |
| `after_learn.context_rare` | Changed | `3486c4abf573e373` | `a0cd65530e364b9f` |
| `after_turn.context` | Changed | `581a71fbc22bffb6` | `d4fa50d49f6a5aae` |
| `after_turn.search` | Changed | `796e9a2ca39201d2` | `e43c44a3caa82bb6` |
| `context.hit.0` | Changed | `8c0d8239fcbd7be7` | `d60ce3536d4d6231` |
| `context.hit.1` | Changed | `4fe5a05dfeed3403` | `2eda72ffa37b30c7` |
| `context.hit.2` | Changed | `288b6fbec7381ff0` | `0efd36fc763a3af9` |
| `context.miss.0` | Changed | `35418db6787fc3e8` | `f61181c1bdc3d849` |
| `context.rare.0` | Changed | `35418db6787fc3e8` | `469bfd11cdec0ba5` |
| `search.hit.0` | Changed | `6691e18de641a2ce` | `08b15c9f5cdbb450` |
| `search.hit.2` | Changed | `74e8e8aed732af4d` | `7cd23bf2cfcc24df` |
| `search.hit.3` | Changed | `5a87bc28cd057ab3` | `76c6fe592c633863` |
| `search.hit.4` | Changed | `d9baddab451c5bc6` | `2f47472749ffe165` |
| `search.hit.5` | Changed | `0f4f93d15bac1161` | `909d1c40935fbb45` |
| `after_learn.facts_now` | Neither | `error` | `timeout` |
| `after_learn.snapshot` | Neither | `error` | `not run` |
| `context_at.mid` | Neither | `error` | `timeout` |
| `facts_at.mid` | Neither | `error` | `timeout` |
| `snapshot.hit.0` | Neither | `error` | `timeout` |
| `after_maintenance.context` | New | `error` | `9609a1edd4bfbb95` |
| `after_maintenance.search` | New | `error` | `5e236e0a5dbd83fd` |
| `after_learn.search` | Same | `321c9c042f1f844b` | `321c9c042f1f844b` |
| `search.hit.1` | Same | `1a782451b51a70e9` | `1a782451b51a70e9` |
| `search.miss.0` | Same | `41ccf26d16b62788` | `41ccf26d16b62788` |
| `search.miss.1` | Same | `41ccf26d16b62788` | `41ccf26d16b62788` |
| `search.rare.0` | Same | `e2885b0c85b17829` | `e2885b0c85b17829` |
| `search.rare.1` | Same | `e97d987db9f264fd` | `e97d987db9f264fd` |
| `search.rare.2` | Same | `ab45649f24b647d6` | `ab45649f24b647d6` |

## Work flagged by the comparison

Each line below comes from the scale comparison. Counts refer to shared samples.

```text
- 1000 cold_start: tokens mean 982 -> 1212 (30 of 30 shared samples differ)
- 1000 get_context: tokens mean 930 -> 1207 (200 of 200 shared samples differ)
- 1000 turn_with_extraction: extracted mean 6 -> 5.04 (24 of 25 shared samples differ)
- 1000 compaction: extracted mean 6 -> 5.04 (24 of 25 shared samples differ)
- 1000 maintenance: report retiredKnowledgeIds 288 -> 322
- 1000 maintenance: report reverifiedKnowledgeIds 348 -> 259
- 1000 maintenance: report demotedKnowledgeIds 357 -> 0
- 1000 facts_at_early: results mean 65 -> 555 (200 of 200 shared samples differ)
- 1000 facts_at_mid: results mean 55 -> 306 (200 of 200 shared samples differ)
- 1000 context_at_mid: tokens mean 1289 -> 1896 (200 of 200 shared samples differ)
- 1000 snapshot: tokens mean 1774 -> 1957 (200 of 200 shared samples differ)
- 1000 get_context_idle_120d: tokens mean 930 -> 1205 (200 of 200 shared samples differ)
- 1000 get_context_idle_365d: tokens mean 930 -> 1205 (200 of 200 shared samples differ)
- 1000 get_context_equal_trust: tokens mean 339 -> 211 (200 of 200 shared samples differ)
- 1000 get_context_10_tenants: tokens mean 351 -> 213 (200 of 200 shared samples differ)
- 100000 cold_start: tokens mean 1221 -> 1445 (8 of 8 shared samples differ)
- 100000 get_context: tokens mean 1164 -> 1438 (18 of 18 shared samples differ)
- 100000 turn_with_extraction: extracted mean 5.8 -> 5.1 (10 of 10 shared samples differ)
- 100000 compaction: extracted mean 5.8 -> 5.1 (10 of 10 shared samples differ)
- 100000 facts_at_early: results mean 71 -> 593 (1 of 1 shared samples differ)
- 100000 get_context_idle_120d: tokens mean 1174 -> 1466 (24 of 24 shared samples differ)
- 100000 get_context_idle_365d: tokens mean 1174 -> 1466 (24 of 24 shared samples differ)
- 100000 get_context_equal_trust: tokens mean 330 -> 206 (15 of 15 shared samples differ)
- 100000 get_context_10_tenants: tokens mean 338 -> 212 (165 of 165 shared samples differ)
- 1000000 cold_start: tokens mean 1261 -> 1483 (1 of 1 shared samples differ)
- 1000000 get_context: tokens mean 1261 -> 1469 (1 of 1 shared samples differ)
- 1000000 turn_with_extraction: extracted mean 3 -> 6 (1 of 1 shared samples differ)
- 1000000 compaction: extracted mean 3 -> 6 (1 of 1 shared samples differ)
- 1000000 facts_at_early: results mean 68 -> 593 (1 of 1 shared samples differ)
- 1000000 get_context_idle_120d: tokens mean 1069 -> 1382 (1 of 1 shared samples differ)
- 1000000 get_context_idle_365d: tokens mean 1069 -> 1382 (1 of 1 shared samples differ)
- 1000000 get_context_equal_trust: tokens mean 330 -> 206 (15 of 15 shared samples differ)
- 1000000 get_context_10_tenants: tokens mean 324 -> 179 (1 of 1 shared samples differ)
```
