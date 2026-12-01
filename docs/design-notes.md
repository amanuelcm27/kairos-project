# Design notes

_The five-page assessment was the only PDF supplied; the separate “attached Scenario 1 PDF” was not present. Quotes below are from the supplied pages. Page 2 is authoritative, as instructed._

## A. Requirement review

**A1. “1% of D” vs the 80¢ whole-contract reservation.** Quotes: `max_buy_debit = 1% of D  # fees included`; `opening_cash_D_cents = 50000`; “Reserve its maximum buy debit using the 80¢ cap”; `mock_fee_cents = filled_quantity  # 1 cent/contract`.

D = 50,000¢ → 1% = **500¢ ($5.00)**. At 80¢ + 1¢ fee, one contract = **81¢**, so `floor(500/81) = 6` contracts and the maximum debit is `6 × 81 = 486¢ ($4.86)`, not $5.00. The engine reserves **486¢**; 14¢ cannot buy a whole contract. “Maximum buy debit” is being used for both the $5 budget and the reserved amount.

**A2. The $5 → $2 → $3 rollover split does not follow from the reservation rule.** Quotes: page 5, “a $2 fee-inclusive fill … $3 remaining reservation … a $3 fill executed immediately after midnight”; page 2, “Reserve its maximum buy debit using the 80¢ cap”; page 3, “Replace reservation portions with verified owned cost/fees … release only confirmed unused allowance.”

A $2.00 fill at ≤80¢ is possible only with 4 contracts at 49¢ (4 × 50¢ = 200¢) or 5 at 39¢ (5 × 40¢ = 200¢). With a 6-contract order, that leaves 2 or 1 contracts; a $3.00 fill at ≤80¢ needs at least 4 contracts (4 × 75¢ = 300¢), so it cannot fit the remaining quantity. Under the release rule, `q` contracts release `q × 81¢`, not actual cost:

| First fill | Released | Remaining from 486¢ |
|---|---:|---:|
| 2 @80¢ + 2¢ = 162¢ | 162¢ | **324¢** |
| 3 @80¢ + 3¢ = 243¢ | 243¢ | **243¢** |
| 4 @49¢ + 4¢ = 200¢ | 324¢ | **162¢** |

No whole-contract fill leaves exactly 300¢ from 486¢. “$3 remaining” subtracts actual cost, not the per-contract maximum debit; if only cost were released, the remaining 2 contracts would still need 162¢, and the $3 fill would still exceed their quantity. **Corrected:** reserve 486¢; fill 2 @80¢ + 2¢ = 162¢; remain 324¢; fill 4 @74¢ + 4¢ = 300¢; release 24¢. This is executable under page 2; B shows the required $5/$2/$3 trace as normalized units, with the mismatch disclosed.

**A3. “Frozen daily” D vs “new D” at midnight.** Quotes: `opening_cash_D_cents = 50000  # $500, frozen daily`; `max_buy_debit = 1% of D`; page 5, “Show new D, 1% limit”.

If D is frozen for the whole run, there is no new D and the limit stays $5.00. If it is frozen only per UTC day, the reset formula is missing. After the $2 fill: D₂ = cash at midnight → **$4.98**; D₂ = C + L → **$5.00**; D₂ = E0 → **$5.00**; D₂ = D₁ − realized loss → another value. Flows, reserved cash and the open position are unstated. The engine freezes D per session and does not roll over; B assumes **D₂ = midnight cash, including reserved cash**.

**A4. “20 contract slots” vs “one active intent/position per contract.”** Quotes: `max_contract_slots = 20`; “One active intent/position per contract”; “20-slot checks”.

One slot = one contract → a 6-contract order uses six slots; 20 × 81¢ = $16.20, making the $100 cap almost irrelevant. One slot = one intent/position → 20 × 6 × 81¢ = **$97.20**, just under $100. The latter is coherent and implemented; “contract slots” is still misleading.

**A5. The daily gross spending cap is never given.** Quotes: “remaining gross daily spending”; `max_filled_buy_orders_per_day = 100`. No numeric cap appears on page 2.

At $4.86 per maximum order, 100 fills can spend $486, nearly all of D. A $100 gross cap (20% of E0, same as total exposure) stops after about 20 maximum orders, so the 100-order quota is unreachable without smaller orders. The engine **assumes $100 (10,000¢)**; T4 overrides caps to isolate the 100-count boundary.

**A6. “Count once” vs daily reset; boundary inclusivity.** Quotes: “Any positive fill counts a distinct buy order once”; `max_filled_buy_orders_per_day = 100`; “may retry after at least two simulated seconds”; “arms for 60 seconds”; `max_trade_age_ms = max_book_age_ms = 2000`.

For a cross-midnight order, “once” can mean once per order lifetime (our reading: day 1 = 1, day 2 = 0) or once per day (1 and 1, double-counting). The boundary wording does not state `<` vs `≤`. We choose: exact arm expiry valid; exact 2,000 ms age fresh; exact 2,000 ms retry allowed; execution time for arm/staleness, clock time for cooldown/retry.

**Owner questions.** (1) Round the 1% budget to whole contracts (our choice), or reserve the full $5.00 and allow an odd/partial contract? Is the 14¢ reusable? (2) Is the $5/$2/$3 example authoritative accounting, or are the 80¢/1¢ rules authoritative execution? (3) Reset D from cash, net equity or a separate risk-capital allocation; include flows and reserved cash? (4) Does a partial fill free a slot, or only a terminal/reconciled outcome? (5) What is the daily gross cap, does it include fees, is it gross or net of sales, and when does it reset? (6) Is “count once” per order or per UTC day, and are the boundaries inclusive?

## B. Rollover and production readiness

**B1. Required normalized trace ($5 / $2 / $3).** Synthetic timestamps; IOC in economic intent, not a resting order.

| Time (UTC) | Event | Cash | Reserved | Free | Day gross | Day count |
|---|---|---:|---:|---:|---:|---:|
| 2026-01-15 23:59:58.000 | Day 1: D₁ = 50,000¢; 1% = 500¢ | 50,000 | 0 | 50,000 | 0 | 0 |
| 23:59:58.500 | Reserve $5.00 maximum | 50,000 | 500 | 49,500 | 0 | 0 |
| 23:59:59.200 | $2.00 fee-inclusive fill (received 23:59:59.400) | 49,800 | 300 | 49,500 | 200 | **1** |
| 2026-01-16 00:00:00.000 | Day 2: D₂ = cash at midnight = 49,800¢; 1% = 498¢ | 49,800 | 300 | 49,500 | **0** | **0** |
| 00:00:01.000 | $3.00 fill executed; received 00:00:05.000 | 49,500 | 0 | 49,500 | 300 | **0** |
| 00:00:05.000 | Late receipt reconciled; no second debit | 49,500 | 0 | 49,500 | 300 | 0 |

Day 1 debits 200¢, count 1. Day 2 debits 300¢, count 0 under “once per order lifetime”; under a per-day count it would be 1 (A6). Total debit 500¢, total count 1. D₂ is 49,800¢ (1% = 498¢), not post-fill cash 49,500¢; the midnight snapshot is what “frozen daily” means.

**B2. Literal whole-contract variant.** Reserve 486¢. Day 1: 2 @80¢ + 2¢ = 162¢ → cash 49,838¢, reserved 324¢, count 1, gross 162¢; D₂ = 49,838¢, 1% = 498¢. Day 2: 4 @74¢ + 4¢ = 300¢ → cash 49,538¢, reserved 0, count 0, gross 300¢; 24¢ unused released. This is what the engine’s rules produce.

**B3. Alternate terminal cancellation.** At 00:00:03.000 the remainder is confirmed `TERMINAL` (received 00:00:04.000), no fill. Release 300¢: cash 49,800¢, reserved 0, free 49,800¢; Day 2 gross 0, count 0. The order closes; no position or fill is fabricated. In the literal variant, cancel 324¢ instead.

**B4. Unknown first-fill attribution.** If the first $2 fill is `UNKNOWN` across midnight, the engine cannot know whether the 200¢ debit and count belong to Day 1 or Day 2. It must keep the 500¢ reservation (or 486¢ literal), leave cash unchanged, retain the unresolved order and block new entries. It must not apply the later $3 fill against an unverified remainder or guess the count. Reconcile fill ID, order ID and execution timestamp first; then assign the debit/count and release the unused allowance. A late receipt does not by itself prove the execution day.

**B5. Missing midnight baseline blocks new entries.** Without a persisted midnight snapshot (`dayKey`, `D₂`, `cashAtMidnight`, `grossBuySpendToday`, `filledBuysToday`, open reservations, `awaitingRollover`), a $3 fill received at 00:00:05 cannot be attributed to Day 2, and Day 2’s 1% limit is undefined. Applying it to Day 1 overstates Day 1 gross; applying it to Day 2 could exceed the per-buy limit or reserve against the wrong D. Safe behavior is to block new entries, preserve the reservation and require explicit rollover/reconciliation. This is why the engine does not silently roll over.

**B6. What the mock does not prove.** Production orderbook precision, exchange fee rounding, API budgets/backoff/idempotency, authentication, ownership/manual interference, full depth-based loss valuation, fenced crash takeover and observability. The panel is a read-only JSON view, not in the order path. Before LIVE: isolate engine/UI/connector behind an adapter, run replay and shadow-mode reconciliation, add a kill switch/runbook, verify fee/limit arithmetic against fixtures, exercise fenced failover, and require manual sign-off on unresolved orders and loss valuation. “LIVE” is only a simulated mode name; no real integration exists.
