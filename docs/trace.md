# Representative state/action trace

Source: `fixtures/demo-scenario.json` → `npm run replay` → `artifacts/replay-export.json` and `ui/public/replay-export.json`. All times are UTC. All amounts are synthetic cents.

## Action trace

| Time (UTC) | Input / decision | Commands and effect | Cash | Reserved | Held | Filled buys |
|---|---|---|---:|---:|---:|---:|
| 14:30:00.000 | A book: YES 79×10, NO 20×10 | Book accepted | 50,000 | 0 | 0 | 0 |
| 14:30:00.100 | A trade 79 | `SIGNAL_ARMED` for 60 s | 50,000 | 0 | 0 | 0 |
| 14:30:00.200 | A trade 80 (79→80) | `SIGNAL_CONSUMED`; `SUBMIT_BUY` 6 @≤80; fill 6 @80 + 6¢ fee; B_entry = 79 | 49,514 | 0 | 6 | 1 |
| 14:30:01.000 | A book: YES 78×10 | `EXIT_TRIGGERED` (B(6)=78 < 79); `SUBMIT_SELL` 6 @≥76; fill 2 @76 + 2¢ fee; 4 remain latched | 49,664 | 0 | 4 | 1 |
| 14:30:01.500 | A book: YES 85×10 | Rebound ignored; `EXIT_RETRY_WAIT` until 14:30:03.000 | 49,664 | 0 | 4 | 1 |
| 14:30:03.000 | A book: YES 84×10 | Retry from fresh bid: `SUBMIT_SELL` 4 @≥82; fill 1 @82 + 1¢ fee; 3 remain latched | 49,745 | 0 | 3 | 1 |
| 14:30:03.500 | B book: YES 70×5, NO 19×5 (ask 81) | Book accepted | 49,745 | 0 | 3 | 1 |
| 14:30:03.600 | B trade 79 | `SIGNAL_ARMED` | 49,745 | 0 | 3 | 1 |
| 14:30:03.700 | B trade 80 | `SIGNAL_CONSUMED`; `ENTRY_BLOCK` = `ASK_ABOVE_LIMIT`; cooldown starts | 49,745 | 0 | 3 | 1 |
| 14:30:04.200 | C trade 80 | `SIGNAL_CONSUMED`; `SUBMIT_BUY` 6 @≤80; scripted `UNKNOWN`; 486¢ retained | 49,745 | 486 | 3 | 1 |
| 14:30:05.000 | A book: YES 83×10 | Latched retry: `SUBMIT_SELL` 3 @≥81; scripted terminal zero fill; retry at 14:30:07.000 | 49,745 | 486 | 3 | 1 |
| 14:30:05.100 | Operator `PAUSE` | Mode `EXIT_ONLY`; `RECONCILE_ORDER` for C; reservation retained | 49,745 | 486 | 3 | 1 |
| 14:30:05.400 | A book: YES 79×10 | `EXIT_RETRY_WAIT` until 14:30:07.000 | 49,745 | 486 | 3 | 1 |
| 14:30:05.700 | D trade 80 after 79 | `SIGNAL_CONSUMED`; `ENTRY_BLOCK` = `MODE_NOT_LIVE` | 49,745 | 486 | 3 | 1 |

## Final exported view

```json
{
  "mode": "EXIT_ONLY",
  "riskHalted": false,
  "recoveryRequired": false,
  "filledBuysToday": 1,
  "maxFilledBuysPerDay": 100,
  "cash": { "totalCents": 49745, "reservedCents": 486, "freeCents": 49259 },
  "heldQty": 3,
  "stopReferenceCents": 79,
  "exitState": "LATCHED",
  "positions": [
    {
      "ticker": "KX-DEMO-A",
      "gameId": "GAME-ALPHA",
      "heldQty": 3,
      "costBasisCents": 243,
      "stopReferenceCents": 79,
      "stopLatched": true,
      "exitState": "LATCHED",
      "sellRetryAtMs": 1768487407000
    }
  ],
  "entryBlockReasons": [
    { "ticker": "KX-DEMO-B", "reason": "ASK_ABOVE_LIMIT", "atMs": 1768487403700 },
    { "ticker": "KX-DEMO-D", "reason": "MODE_NOT_LIVE", "atMs": 1768487405700 }
  ]
}
```

The unresolved `KX-DEMO-C` buy (`ORD-0004`) remains `UNKNOWN` with `reservedCents: 486` and `pendingSlot: true`; `PAUSE` requested reconciliation rather than fabricating a cancellation. The latched `KX-DEMO-A` position keeps its original 79¢ reference through partial sales and the 85¢ rebound. The zero-fill sell did not close the position or reset the latch.
