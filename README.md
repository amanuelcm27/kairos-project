# Kairos — safe trading simulation

A local, event-driven prototype of the Kairos assessment feature: a guarded IOC strategy engine, a scripted local exchange adapter, durable JSON state with a serialized admission boundary, six executable test groups, a replay runner, and a read-only React/Vite status panel.

> **Safety boundary.** Every market, fill, balance and timestamp is synthetic. The project has **no** real or exchange-demo trading, API credentials, account connection, production access, money movement, deployment, network calls or production connector. `LIVE` is only a simulated mode name. The UI is read-only and cannot place or cancel anything.

## Requirements

- Node.js **>= 20.19** (verified on Node **26.13.1**, npm **11.20.0**).
- Windows, macOS or Linux. No database, Docker, exchange account or network access required.

## Install, test, replay, UI

```bash
npm install          # installs from package-lock.json; no runtime network needed
npm test             # 32 tests across T1–T6; local only, no credentials
npm run typecheck    # strict TypeScript, no emit
npm run replay       # runs fixtures/demo-scenario.json
npm run ui           # Vite dev server for the read-only panel
npm run ui:build     # static build in dist/ui
npm run build        # typecheck + UI build
```

`npm run replay` writes:

- `artifacts/replay-export.json` — full exported state, audit/trace and UI view.
- `ui/public/replay-export.json` — the snapshot the panel fetches.

The default replay is deliberately representative: a guarded entry, a partial latched exit, a rebound, a terminal zero-fill retry, an 81¢-ask skip, an `UNKNOWN` buy reservation, a `PAUSE` to `EXIT_ONLY`, and a mode-blocked crossing. See `docs/trace.md` for the human-readable action trace.

To replay another fixture:

```bash
npm run replay:custom -- fixtures/demo-scenario.json --out artifacts/custom.json --ui-out ui/public/replay-export.json
```

The engine itself is console/library only. The UI is a static JSON-backed Vite app; no HTTP API or control endpoint is implemented.

### Environment note: Rollup WASM override

On this Windows host, Application Control blocked Rollup's native `.node` binary (`rollup.win32-x64-msvc.node`). `package.json` therefore maps `rollup` to `@rollup/wasm-node` through `overrides`, and the lockfile pins it. The WASM build is functionally equivalent for Vite/Vitest here. On a host that allows native Rollup, the override and the extra dev dependency can be removed; the engine/tests do not depend on Rollup. This is an environment workaround, not an application dependency.

## Architecture

| Path | Purpose |
|---|---|
| `src/engine/types.ts` | Domain types: events, commands, orders, positions, audit, UI/replay exports. |
| `src/engine/config.ts` | Page 2 authoritative profile; frozen-D 1% helper; UTC day key. |
| `src/engine/books.ts` | Best YES bid, buying ask (`100 − NO bid`), `B(q)`/qualifying depth, exit floor. |
| `src/engine/state.ts` | Initial state, clone, shape validation. |
| `src/engine/lock.ts` | In-process async serial queue; one admission boundary. |
| `src/engine/engine.ts` | Event handlers, signal lifecycle, admission, sizing, exits, fills/outcomes, modes, halt, persistence. |
| `src/adapters/scriptedExchange.ts` | Deterministic auto fills plus scripted partial/zero/`UNKNOWN` programs. |
| `src/replay.ts` | Console replay runner; exports state/action trace and UI snapshot. |
| `tests/helpers.ts` | Manual clock, harness, driver, audit helpers, state seeding. |
| `tests/t1…t6` | Independent executable test groups. |
| `ui/` | React 19 + Vite 7 read-only panel. |

### Event contract

- **Trade:** `{ id, ticker, gameId, seq, executedAtMs, receivedAtMs, priceCents }`
- **Book:** `{ id, ticker, seq, executedAtMs, receivedAtMs, yesBids: [[price, qty]], noBids: [[price, qty]] }`
- **Fill:** `{ fillId, orderId, side: "BUY"|"SELL", qty, priceCents, feeCents, executedAtMs, receivedAtMs }`
- **OrderOutcome:** `{ orderId, status: "TERMINAL"|"UNKNOWN" }`
- **OperatorAction:** `{ action: "PAUSE"|"STOP"|"RESUME" }`
- **Valuation:** `{ netLiquidationCents, externalNetFlowCents? }`

Public mutators (`handleTrade`, `handleBook`, `handleFill`, `handleOrderOutcome`, `handleOperator`, `handleValuation`, `applyExternalAllocation`) all run through one `SerialQueue`. They return an `EventResult` containing accepted/code/message, emitted `EngineCommand[]`, and state is inspectable via `exportState()`, `exportView()` and `exportReplay()`.

## Assumptions

1. **Page 2 is authoritative.** The separate “attached Scenario 1 PDF” with background dollar examples was not supplied; the five-page assessment was the only PDF. No source implementation fees or milestones are used.
2. **D is frozen intraday.** `D = 50,000¢`; 1% = `500¢`. At the 80¢ cap plus the 1¢ fee, one contract = `81¢`, so the largest whole-contract quantity is `floor(500 / 81) = 6`, and the maximum buy debit is `6 × 81 = 486¢`. Fourteen cents remain unallocated.
3. **Daily gross spend cap = 10,000¢.** The brief names “remaining gross daily spending” but publishes no number. We use the total exposure cap (`20% of E0`) as the conservative assumption. T4 overrides caps to isolate the 100-count boundary.
4. **A “slot” is one pending entry or open position, not one contract.** 20 slots × 6 contracts × 81¢ = 9,720¢, just under the 10,000¢ total exposure cap. One active intent/position per ticker; no topping up.
5. **Buying ask = 100¢ − NO bid.** Eligible buying depth comes from NO levels at asks ≤ 80¢. Qualifying YES depth is positive depth at or above `max(1¢, best YES bid − 2¢)`; buy entries require it to cover the full planned quantity and **skip rather than resize** if it cannot.
6. **B_entry comes from the persisted pre-submission book.** `B(q)` is gross proceeds through qualifying YES depth divided by `q`. The stop triggers only when `B(q) < B_entry(q)`; equality does not. Entry fees affect cost basis/P&L, not the stop comparison.
7. **Exits are fixed and latched.** A permitted IOC sell uses `max(1¢, fresh best YES bid − 2¢)`, never entry minus 2¢, and sells no more than verified bot-owned quantity. No bids means blocked, not sold. A terminal/reconciled partial exit retries after at least 2,000 ms; `UNKNOWN` blocks another sell until reconciled. Stale/missing books are not zero marks.
8. **Cooldown and arm.** A fresh ordered trade at ≤79¢ arms for 60 s from execution time. The first 79→≥80 crossing consumes the arm once. A skip, confirmed zero fill, or fully closed position starts a 60 s cooldown; a new ≤79¢ observation after cooldown is required before another crossing. Lows during cooldown do not arm.
9. **Boundaries are inclusive where tested.** A crossing at exactly `armedAt + 60,000` is valid; a trade/book exactly 2,000 ms old is fresh; an exit retry at exactly 2,000 ms is allowed. Arm/staleness use execution timestamps; cooldown/retry use the injected clock.
10. **Ledger.** Whole contracts, integer cents, 1¢/contract fee each side. A buy reserves its maximum debit; actual fills debit cash and release the corresponding per-contract allowance. Sales credit proceeds net of fee. Duplicate fill IDs are ignored. A positive fill counts a distinct buy order once; later fills do not add counts. Sales never refund the daily buy count or gross buy spend. Exposure = remaining entry cost/fees plus maximum pending buy debits, not current market value.
11. **Risk.** Loss = `max(0, E0 + externalNetFlow − C − L)`; equality at 2,500¢ triggers `RISK_HALTED`. `LIVE` moves to `EXIT_ONLY`; `OFF`/`DEMO`/`STOPPING` gain no write permissions. The halt never clears automatically, survives save/load, and is not cleared by price recovery or deposits. Untriggered positions are not automatically sold; latched exits continue where the mode permits.
12. **Recovery.** `fromState`/`fromSerialized` default `recoveryRequired = true`; new entries are blocked until an explicit simulated `RESUME`. Exits remain permitted. Unresolved orders/reservations are retained; nothing is blindly resubmitted.
13. **Modes.** `LIVE` guards buys/exits; `EXIT_ONLY` blocks buys and cancels/reconciles pending buys; `OFF` emits no simulated production-write commands including cancellation; `STOPPING` allows only cancellation/reconciliation; `DEMO` is write-suppressed. `PAUSE` moves `LIVE → EXIT_ONLY`, is idempotent in `EXIT_ONLY`, and leaves `OFF`/`STOPPING`/`DEMO` unchanged.
14. **No rollover implementation.** UTC day keys are tracked, but the engine does not automatically reset D, counters or reservations at midnight. The required written trace is in `docs/design-notes.md`.

## Implemented / partial / not implemented (mapped to T1–T6)

| Group | Status | What is covered | Tests |
|---|---|---|---|
| **T1** Signal lifecycle | **Implemented** | 79→80 one guarded buy; already-high startup; duplicate/out-of-order/stale/future; exact expiry and +1 ms; 81¢ ask skip and 80¢ no-revive; cooldown + new low/cross; zero fill no-revive | 7 |
| **T2** Sizing/depth | **Implemented** | D=$500, 6 contracts @80, 486¢ reserve/debit, B_entry 79; absent/insufficient qualifying YES depth skips; deposit/sale/fee reconciliation does not change frozen D or the 1% allocation | 4 |
| **T3** Fixed/latched exits | **Implemented** | Equality 79 holds; 78 triggers; partial sale + 85 rebound stays latched; fresh-bid retry; 75¢ best bid; no bids blocked; stale book; oversell rejection; original B_entry across save/load | 6 |
| **T4** Quota/exposure/concurrency | **Implemented** | 99 seeded + two concurrent crossings → at most one; partial first fill is the 100th count; later fills no count; zero-fill releases slot; protective exit at 100; total/per-game caps at equality and +1¢ with pending reservations and two tickers in one game | 5 |
| **T5** Unknown/restart | **Implemented** | UNKNOWN buy/exit; malformed-state rejection; save/reconstruct; obligations retained; no resend/re-entry; explicit RESUME; partial + terminal reconcile; duplicate fill ignored exactly once; exit retry after reconciliation | 3 |
| **T6** Modes/loss halt | **Implemented** | PAUSE from all five modes + repeated EXIT_ONLY; STOPPING write scope; OFF/DEMO no production writes; loss equality and +1¢; $100 allocation cannot hide loss; halt survives save/load; latched exits preserved; untriggered positions retained | 7 |
| Persistence/locking | **Implemented** | JSON save/load, shape validation, in-process serial queue. No database/distributed lease. | T5 + helpers |
| Replay/UI | **Implemented** | Console replay, JSON state/action trace, read-only React/Vite panel. | replay + manual |
| UTC rollover | **Not implemented** (written trace only) | Day key exists; no automatic D/counter/reservation reset. | — |
| Separate DEMO ledger | **Partial/interpretation** | DEMO is a write-suppressed mode over the same synthetic ledger; no production management is activated. Not a second isolated ledger. | T6 |
| Production connector | **Not implemented** (out of scope/forbidden) | No auth, network, exchange SDK, API budgets/backoff, deployment. | — |
| Full depth valuation/polling | **Partial** | Fixtures supply conservative `L`; no continuous polling or full portfolio depth model. | T6 |
| Observability | **Partial** | Audit trail in state and exported JSON; no metrics/tracing backend or log rotation. | — |
| Fenced worker takeover | **Not implemented** | Single-process queue only; no distributed lease/failover. | — |

**Test count:** 6 files, 32 tests, all passing locally. Each group creates fresh state and asserts commands, quantities, state and reservations, not screenshots.

## Known limitations

- **DEMO is not a separate ledger.** It is a write-suppressed mode over the same simulated ledger. There is no production ledger to cross into, and `DEMO` emits no write commands, but a strict “separate ledger” requirement is only partially met.
- **No UTC rollover.** The design note gives the expected ledger trace; the engine does not execute it. A production version needs a persisted midnight baseline, day-key fencing, and reconciliation of late fills.
- **Daily gross spend cap is assumed** as 10,000¢ because the brief does not publish one. This may make the 100-order quota non-binding in normal configuration.
- **No real orderbook precision.** The scripted adapter walks synthetic levels; it does not model price-time priority, level aggregation, exchange fee schedules, or API idempotency semantics.
- **Loss valuation is fixture-supplied.** `L` is trusted. If no valuation has arrived, `verifiedDailyLoss()` treats the loss as 0, so a production system must require fresh `L` before enabling buys. There is no independent depth mark or polling.
- **State validation is not a full semantic audit.** The load path checks schema, config, mode, booleans and baseline/day counter types, but it does not prove every cross-field invariant (for example, that every reservation is consistent with its order quantity). A production load should run an explicit ledger audit.
- **No production controls.** No authentication, ownership checks, manual-interference handling, API budgets/backoff, fenced leases, crash takeover, metrics, tracing or alerting.
- **Recovery defaults conservative.** `fromState` requires an explicit RESUME unless `requireResume: false` is passed for synthetic seeding. The CLI/replay does not expose a RESUME command; fixtures that reconstruct state should add one.
- **UI is a single snapshot.** It shows the first position in the top “held/stop/exit” metrics and all positions in the table. It has no controls, filters or live updates.
- **Audit growth.** The audit lives in state and is exported in full; long runs should rotate or cap it.
- **No screen recording.** Optional in the brief; not supplied.
- **Rollup WASM override** is an environment workaround; see the note above.

## Time spent

Recorded agent-assisted build time: **~1 h 20 min** (10:36–11:58 local on 2026-12-01), including setup, engine, tests, replay, UI and documentation. This is **not** a claim that the 4-hour target was used; candidate review, walkthrough preparation and any personal verification time should be added by the candidate. The assessment asks for actual time, so this is reported honestly rather than padded.

## Representative trace and design notes

- **Exported state/action trace:** `artifacts/replay-export.json` (full state + audit) and `docs/trace.md` (readable table).
- **Design notes A + B:** `docs/design-notes.md` (maximum two pages combined).
- **Replay fixture:** `fixtures/demo-scenario.json`.

## Submission contents

- **Source:** `src/engine/`, `src/adapters/`, `src/replay.ts`, `tests/`, `ui/`.
- **Dependency lockfile:** `package-lock.json`.
- **Fixture:** `fixtures/demo-scenario.json`.
- **Replay export:** `artifacts/replay-export.json` and `ui/public/replay-export.json`.
- **Readable trace:** `docs/trace.md`.
- **Design notes:** `docs/design-notes.md`.
- **README:** this file (commands, runtime, assumptions, checklist, time, limitations, disclosure).
- `node_modules/`, `dist/` and secrets are excluded by `.gitignore`; the UI is rebuilt with `npm run ui:build`.

## AI / library disclosure

- **AI:** built with **DeepSeek V4.1 Flash Free** through **OpenCode**. The model generated the initial engine, adapter, tests, replay runner, UI and documentation from the supplied assessment. Validation: `npm test` (32/32), `npm run typecheck`, `npm run ui:build`, `npm run replay`, and manual inspection of the rendered panel. No network calls, credentials, production data or private employer code were used. The candidate must review and be able to explain every module, and should treat this as a starting point for the 30-minute walkthrough.
- **Libraries:** Node.js/TypeScript; Vitest for tests; `tsx` for the replay runner; React 19, React DOM and Vite 7 for the panel; `@vitejs/plugin-react`; `@rollup/wasm-node` only as the environment workaround described above. No exchange SDK, database, HTTP framework or production connector is used.
- **Why these libraries:** Vitest and `tsx` keep the engine tests/replay local and fast; React/Vite satisfy the required status component; the WASM Rollup override works around a host policy block. All are dev/build-time or UI-only; the engine has no third-party runtime dependency.
