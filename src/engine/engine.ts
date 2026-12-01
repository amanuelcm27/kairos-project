import {
  bestBuyingAsk,
  bestYesBid,
  bValue,
  isBelowStop,
  normalizeLevels,
  qualifyingYesDepth,
  yesExitFloor
} from './books.js';
import { makeConfig, maxBuyLimitForDay, utcDay, SYSTEM_CLOCK } from './config.js';
import { SerialQueue } from './lock.js';
import { assertStateShape, cloneState, createInitialState } from './state.js';
import type {
  AdapterFillSpec,
  AdapterResult,
  AuditEntry,
  AuditKind,
  BookEvent,
  Clock,
  ContractMeta,
  EngineCommand,
  EngineEvent,
  EngineState,
  EventResult,
  ExchangeAdapter,
  FillEvent,
  Mode,
  OperatorActionEvent,
  OrderOutcomeEvent,
  OrderRecord,
  PositionState,
  ProfileConfig,
  ReplayExport,
  StoredBook,
  TradeEvent,
  UiSnapshot,
  ValuationEvent
} from './types.js';

const ENTRY_PRICE_CAP = 80;

export interface EngineDeps {
  clock?: Clock;
  adapter?: ExchangeAdapter;
}

export interface FromStateOptions {
  /**
   * Save/load recovery is conservative: by default a reconstructed engine
   * requires an explicit RESUME before any new entry. Tests that intentionally
   * seed a synthetic ledger can opt out.
   */
  requireResume?: boolean;
}

interface EntryPlan {
  qty: number;
  reason?: string;
}

interface ContractResolution {
  ok: boolean;
  meta?: ContractMeta;
  code?: string;
  message?: string;
}

/**
 * Event-driven safe trading engine.
 *
 * Every public mutator runs inside one SerialQueue. Commands are returned (and
 * audited) for inspection; the scripted adapter is local and deterministic.
 */
export class KairosEngine {
  private readonly state: EngineState;
  private readonly clock: Clock;
  private readonly adapter?: ExchangeAdapter;
  private readonly queue = new SerialQueue();

  private constructor(state: EngineState, deps: EngineDeps = {}) {
    assertStateShape(state);
    this.state = cloneState(state);
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.adapter = deps.adapter;
  }

  static create(options: {
    nowMs?: number;
    mode?: Mode;
    contracts?: ContractMeta[];
    config?: ProfileConfig;
    configOverrides?: Partial<ProfileConfig>;
    state?: EngineState;
  } = {}, deps: EngineDeps = {}): KairosEngine {
    if (options.state) {
      // Route reconstructed state through the same conservative recovery gate
      // as fromState/fromSerialized. Callers who intentionally seed a fresh
      // synthetic ledger should use fromState(..., { requireResume: false }).
      return KairosEngine.fromState(options.state, deps);
    }
    const config =
      options.config ??
      (options.configOverrides ? makeConfig(options.configOverrides) : undefined);
    return new KairosEngine(
      createInitialState({
        nowMs: options.nowMs ?? (deps.clock ?? SYSTEM_CLOCK).now(),
        mode: options.mode,
        contracts: options.contracts,
        config
      }),
      deps
    );
  }

  static fromState(state: EngineState, deps: EngineDeps = {}, options: FromStateOptions = {}): KairosEngine {
    const cloned = cloneState(state);
    if (options.requireResume !== false) {
      cloned.recoveryRequired = true;
    }
    const engine = new KairosEngine(cloned, deps);
    engine.state.lastNowMs = engine.clock.now();
    engine.audit('STATE', 'STATE_LOADED', 'State reconstructed; new entries require explicit RESUME unless resumed.', {
      data: { recoveryRequired: engine.state.recoveryRequired }
    });
    return engine;
  }

  static fromSerialized(serialized: string, deps: EngineDeps = {}, options: FromStateOptions = {}): KairosEngine {
    const parsed: unknown = JSON.parse(serialized);
    assertStateShape(parsed);
    return KairosEngine.fromState(parsed, deps, options);
  }

  // -------------------------------------------------------------------------
  // Serialized public event handlers
  // -------------------------------------------------------------------------

  handleTrade(event: TradeEvent): Promise<EventResult> {
    return this.queue.runExclusive(() => {
      const commands: EngineCommand[] = [];
      return this.ingestTrade(event, this.clock.now(), commands);
    });
  }

  handleBook(event: BookEvent): Promise<EventResult> {
    return this.queue.runExclusive(() => {
      const commands: EngineCommand[] = [];
      return this.ingestBook(event, this.clock.now(), commands);
    });
  }

  handleFill(event: FillEvent): Promise<EventResult> {
    return this.queue.runExclusive(() => {
      const commands: EngineCommand[] = [];
      const applied = this.applyFill(event, this.clock.now(), commands);
      return this.result(
        applied.accepted,
        applied.code,
        applied.message,
        commands
      );
    });
  }

  handleOrderOutcome(event: OrderOutcomeEvent): Promise<EventResult> {
    return this.queue.runExclusive(() => {
      const commands: EngineCommand[] = [];
      const applied = this.applyOrderOutcome(event, this.clock.now(), commands);
      return this.result(applied.accepted, applied.code, applied.message, commands);
    });
  }

  handleOperator(event: OperatorActionEvent): Promise<EventResult> {
    return this.queue.runExclusive(() => {
      const commands: EngineCommand[] = [];
      const now = this.clock.now();
      const modeBefore = this.state.mode;
      let code = 'OPERATOR_NOOP';
      let message = `${event.action} had no effect in ${modeBefore}.`;

      if (event.action === 'PAUSE') {
        if (modeBefore === 'LIVE') {
          this.state.mode = 'EXIT_ONLY';
          this.cancelPendingBuys('PAUSE', now, commands);
          code = 'MODE_EXIT_ONLY';
          message = 'PAUSE moved LIVE to EXIT-ONLY and requested cancellation/reconciliation of pending buys.';
        } else if (modeBefore === 'EXIT_ONLY') {
          code = 'MODE_EXIT_ONLY_IDEMPOTENT';
          message = 'PAUSE is idempotent in EXIT-ONLY; no new write commands.';
        } else {
          message = `PAUSE leaves ${modeBefore} unchanged.`;
        }
      } else if (event.action === 'STOP') {
        if (modeBefore === 'LIVE' || modeBefore === 'EXIT_ONLY') {
          this.state.mode = 'STOPPING';
          this.cancelOpenOrders('STOP', now, commands);
          code = 'MODE_STOPPING';
          message = 'STOP moved to STOPPING and requested cancellation of existing orders only.';
        } else if (modeBefore === 'STOPPING') {
          code = 'MODE_STOPPING_IDEMPOTENT';
          message = 'STOP is idempotent in STOPPING; no duplicate write commands.';
        } else {
          message = `STOP leaves ${modeBefore} unchanged; no production management is activated.`;
        }
      } else if (event.action === 'RESUME') {
        this.state.recoveryRequired = false;
        if (modeBefore === 'STOPPING') {
          this.state.mode = 'EXIT_ONLY';
          message = 'RESUME cleared the recovery gate and moved STOPPING to EXIT-ONLY.';
        } else {
          message = `RESUME cleared the recovery gate; mode remains ${this.state.mode}.`;
        }
        if (this.state.riskHalted) {
          message += ' RISK_HALTED remains latched and still blocks buys.';
        }
        code = 'RECOVERY_RESUMED';
      }

      this.audit('DECISION', code, message, {
        atMs: now,
        data: { action: event.action, modeBefore, modeAfter: this.state.mode }
      });
      return this.result(true, code, message, commands);
    });
  }

  handleValuation(event: ValuationEvent): Promise<EventResult> {
    return this.queue.runExclusive(() => {
      const commands: EngineCommand[] = [];
      const now = this.clock.now();
      if (!Number.isInteger(event.netLiquidationCents) || event.netLiquidationCents < 0) {
        return this.result(false, 'INVALID_VALUATION', 'Net liquidation value must be a non-negative integer cent amount.', commands);
      }
      if (
        event.externalNetFlowCents !== undefined &&
        (!Number.isInteger(event.externalNetFlowCents) || event.externalNetFlowCents < 0)
      ) {
        return this.result(false, 'INVALID_VALUATION', 'External net flow must be a non-negative integer cent amount.', commands);
      }
      if (event.externalNetFlowCents !== undefined) {
        this.state.externalNetFlowCents = event.externalNetFlowCents;
      }
      this.state.netLiquidationCents = event.netLiquidationCents;

      const loss = this.verifiedDailyLoss();
      const threshold = this.state.config.lossHaltCents;
      let code = 'LOSS_OK';
      let message = `Verified daily loss ${loss}c is below the ${threshold}c halt threshold.`;

      if (loss >= threshold) {
        if (!this.state.riskHalted) {
          this.state.riskHalted = true;
          message = `Verified daily loss ${loss}c reached the ${threshold}c halt threshold. RISK_HALTED persisted.`;
          if (this.state.mode === 'LIVE') {
            this.state.mode = 'EXIT_ONLY';
            this.cancelPendingBuys('RISK_HALT', now, commands);
            message += ' LIVE moved to EXIT-ONLY.';
          } else {
            message += ` ${this.state.mode} does not gain write permissions.`;
          }
          code = 'RISK_HALTED';
        } else {
          code = 'RISK_HALTED_ALREADY';
          message = `Verified loss ${loss}c remains at/above threshold; RISK_HALTED stays latched.`;
        }
      }

      this.audit(code === 'LOSS_OK' ? 'DECISION' : 'STATE', code, message, {
        atMs: now,
        data: {
          lossCents: loss,
          thresholdCents: threshold,
          cashCents: this.state.cashCents,
          externalNetFlowCents: this.state.externalNetFlowCents,
          netLiquidationCents: event.netLiquidationCents
        }
      });
      return this.result(true, code, message, commands);
    });
  }

  /** Simulated external allocation. Never changes frozen D or the per-buy cap. */
  applyExternalAllocation(cents: number, atMs = this.clock.now()): Promise<EventResult> {
    return this.queue.runExclusive(() => {
      const commands: EngineCommand[] = [];
      if (!Number.isInteger(cents) || cents === 0) {
        return this.result(false, 'INVALID_ALLOCATION', 'Allocation must be a non-zero integer cent amount.', commands);
      }
      if (this.state.cashCents + cents < 0) {
        return this.result(false, 'INVALID_ALLOCATION', 'Allocation would make cash negative.', commands);
      }
      this.state.cashCents += cents;
      this.state.externalNetFlowCents += cents;
      this.audit('STATE', 'EXTERNAL_ALLOCATION', `External allocation ${cents}c applied to cash and F; frozen D unchanged.`, {
        atMs,
        data: { cents, cashCents: this.state.cashCents, D_cents: this.state.baselines.D_cents }
      });
      return this.result(true, 'EXTERNAL_ALLOCATION', 'External allocation applied without changing frozen D.', commands);
    });
  }

  async process(event: EngineEvent): Promise<EventResult> {
    switch (event.type) {
      case 'trade':
        return this.handleTrade(event);
      case 'book':
        return this.handleBook(event);
      case 'fill':
        return this.handleFill(event);
      case 'outcome':
        return this.handleOrderOutcome(event);
      case 'operator':
        return this.handleOperator(event);
      case 'valuation':
        return this.handleValuation(event);
      default: {
        const neverEvent: never = event;
        return this.result(false, 'UNKNOWN_EVENT', `Unknown event type: ${String(neverEvent)}`, []);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Inspection / persistence
  // -------------------------------------------------------------------------

  exportState(): EngineState {
    return cloneState(this.state);
  }

  save(): string {
    return JSON.stringify(this.state);
  }

  getMode(): Mode {
    return this.state.mode;
  }

  isRiskHalted(): boolean {
    return this.state.riskHalted;
  }

  registerContract(meta: ContractMeta): void {
    const existing = this.state.contracts[meta.ticker];
    if (existing && existing.gameId !== meta.gameId) {
      throw new Error(`Ticker ${meta.ticker} already mapped to game ${existing.gameId}`);
    }
    this.state.contracts[meta.ticker] = { ...meta };
  }

  exportView(): UiSnapshot {
    const now = this.clock.now();
    const positions = Object.values(this.state.positions).map((position) => ({
      ticker: position.ticker,
      gameId: position.gameId,
      heldQty: position.qty,
      costBasisCents: position.costBasisCents,
      stopReferenceCents: position.bEntryCents,
      stopLatched: position.stopLatched,
      exitState: position.exitState,
      sellRetryAtMs: position.sellRetryAtMs,
      openedAtMs: position.openedAtMs
    }));
    const entryBlocks = this.state.audit
      .filter((entry) => entry.code === 'ENTRY_BLOCK')
      .slice(-8)
      .map((entry) => ({
        ticker: entry.ticker ?? 'unknown',
        reason: String(entry.data?.reason ?? entry.message),
        atMs: entry.atMs
      }));
    const lastCommands = this.state.audit
      .filter((entry) => entry.kind === 'COMMAND')
      .slice(-8)
      .map((entry) => ({
        atMs: entry.atMs,
        type: String(entry.data?.type ?? entry.code),
        message: entry.message,
        ticker: entry.ticker,
        orderId: entry.orderId
      }));
    const reserved = this.pendingBuyReservations();
    return {
      generatedAtMs: now,
      simulated: true,
      mode: this.state.mode,
      riskHalted: this.state.riskHalted,
      recoveryRequired: this.state.recoveryRequired,
      dayUtc: this.state.day.dayUtc,
      filledBuysToday: this.state.day.filledBuysToday,
      maxFilledBuysPerDay: this.state.config.maxFilledBuyOrdersPerDay,
      maxContractSlots: this.state.config.maxContractSlots,
      cash: {
        totalCents: this.state.cashCents,
        reservedCents: reserved,
        freeCents: this.state.cashCents - reserved
      },
      heldQty: positions.reduce((sum, position) => sum + position.heldQty, 0),
      stopReferenceCents: positions.length > 0 ? positions[0]!.stopReferenceCents : null,
      exitState: positions.length > 0 ? positions[0]!.exitState : null,
      positions,
      entryBlockReasons: entryBlocks,
      lastCommands
    };
  }

  exportReplay(scenario: string): ReplayExport {
    const state = this.exportState();
    return {
      schemaVersion: 1,
      scenario,
      generatedAtMs: this.clock.now(),
      view: this.exportView(),
      state,
      summary: {
        events: state.audit.filter((entry) => entry.kind === 'EVENT').length,
        commands: state.audit.filter((entry) => entry.kind === 'COMMAND').length,
        entryBlocks: state.audit.filter((entry) => entry.code === 'ENTRY_BLOCK').length
      }
    };
  }

  getAudit(): AuditEntry[] {
    return structuredClone(this.state.audit);
  }

  // -------------------------------------------------------------------------
  // Trade / signal lifecycle
  // -------------------------------------------------------------------------

  private ingestTrade(event: TradeEvent, now: number, commands: EngineCommand[]): EventResult {
    const invalid = this.validateStreamEvent(event, now, 'trade');
    if (invalid) return invalid;
    if (!Number.isInteger(event.priceCents) || event.priceCents < 1 || event.priceCents > 99) {
      return this.reject('INVALID_TRADE', `Trade price ${event.priceCents} is outside the 1c-99c grid.`, event.ticker);
    }
    const contract = this.resolveContract(event.ticker, event.gameId);
    if (!contract.ok) return this.reject(contract.code!, contract.message!, event.ticker);

    if (this.state.seenTradeIds[event.id]) {
      return this.reject('DUPLICATE_TRADE', `Trade ${event.id} was already processed.`, event.ticker);
    }
    if (now - event.executedAtMs > this.state.config.maxTradeAgeMs) {
      return this.reject(
        'STALE_TRADE',
        `Trade age ${now - event.executedAtMs}ms exceeds ${this.state.config.maxTradeAgeMs}ms.`,
        event.ticker
      );
    }
    const streamKey = `trade:${event.ticker}`;
    const stream = this.state.streams[streamKey] ?? { lastSeq: 0, lastExecutedAtMs: 0 };
    if (event.seq <= stream.lastSeq) {
      return this.reject('OUT_OF_ORDER_TRADE', `Trade seq ${event.seq} is not after ${stream.lastSeq}.`, event.ticker);
    }
    if (event.executedAtMs < stream.lastExecutedAtMs) {
      return this.reject('OUT_OF_ORDER_TRADE', `Trade executedAtMs moved backwards for ${event.ticker}.`, event.ticker);
    }

    this.state.seenTradeIds[event.id] = true;
    this.state.streams[streamKey] = {
      lastSeq: event.seq,
      lastExecutedAtMs: event.executedAtMs,
      lastId: event.id
    };
    this.state.lastNowMs = now;
    this.audit('EVENT', 'TRADE_ACCEPTED', `Trade ${event.id} ${event.ticker} @${event.priceCents}c seq ${event.seq}.`, {
      ticker: event.ticker,
      gameId: contract.meta!.gameId,
      data: { priceCents: event.priceCents, seq: event.seq, executedAtMs: event.executedAtMs }
    });

    const previousPrice = this.state.lastPrices[event.ticker];
    this.state.lastPrices[event.ticker] = event.priceCents;
    const cooldownUntil = this.state.cooldowns[event.ticker] ?? 0;
    const cooldownActive = now < cooldownUntil;

    // A qualifying low at/below 79c arms for 60s from execution time. While a
    // cooldown is active, lows are ignored so a new low must occur afterwards.
    if (event.priceCents <= 79 && !cooldownActive) {
      const existingArm = this.state.arms[event.ticker];
      const expired =
        existingArm !== undefined &&
        event.executedAtMs > existingArm.armedAtMs + this.state.config.armWindowMs;
      if (!existingArm || expired || event.executedAtMs >= existingArm.armedAtMs) {
        this.state.arms[event.ticker] = {
          armedAtMs: event.executedAtMs,
          armedPriceCents: event.priceCents,
          tradeId: event.id
        };
        this.audit('DECISION', 'SIGNAL_ARMED', `Armed ${event.ticker} for ${this.state.config.armWindowMs}ms from ${event.executedAtMs} at ${event.priceCents}c.`, {
          ticker: event.ticker,
          gameId: contract.meta!.gameId,
          data: { executedAtMs: event.executedAtMs, priceCents: event.priceCents }
        });
      }
    }

    if (event.priceCents < 80) {
      return this.result(true, 'TRADE_ACCEPTED', `Trade accepted at ${event.priceCents}c.`, commands);
    }

    const arm = this.state.arms[event.ticker];
    if (!arm) {
      return this.result(true, 'TRADE_ACCEPTED', 'High trade with no active arm; no entry.', commands);
    }
    if (event.executedAtMs > arm.armedAtMs + this.state.config.armWindowMs) {
      delete this.state.arms[event.ticker];
      this.audit('DECISION', 'SIGNAL_EXPIRED', `Arm for ${event.ticker} expired before the high trade.`, {
        ticker: event.ticker,
        data: { armedAtMs: arm.armedAtMs, executedAtMs: event.executedAtMs }
      });
      return this.result(true, 'SIGNAL_EXPIRED', 'Arm expired; no entry.', commands);
    }
    if (previousPrice === undefined || previousPrice >= 80) {
      return this.result(true, 'TRADE_ACCEPTED', 'Already-high trade did not cross from below 80c.', commands);
    }

    // First qualifying crossing consumes the arm exactly once.
    delete this.state.arms[event.ticker];
    this.audit('DECISION', 'SIGNAL_CONSUMED', `Crossing ${previousPrice}c -> ${event.priceCents}c consumed the arm for ${event.ticker}.`, {
      ticker: event.ticker,
      gameId: contract.meta!.gameId,
      data: { previousPrice, priceCents: event.priceCents, executedAtMs: event.executedAtMs }
    });

    if (cooldownActive) {
      this.audit('DECISION', 'ENTRY_BLOCK', 'Crossing arrived during cooldown; no entry.', {
        ticker: event.ticker,
        gameId: contract.meta!.gameId,
        data: { reason: 'COOLDOWN', cooldownUntil }
      });
      return this.result(true, 'COOLDOWN', 'Crossing arrived during cooldown; no entry.', commands);
    }

    const admission = this.admitEntry(event.ticker, contract.meta!.gameId, event, now, commands);
    if (!admission.entered) {
      this.state.cooldowns[event.ticker] = now + this.state.config.cooldownMs;
      this.audit('DECISION', 'ENTRY_BLOCK', `Entry skipped: ${admission.reason}. Cooldown started.`, {
        ticker: event.ticker,
        gameId: contract.meta!.gameId,
        data: { reason: admission.reason, cooldownUntil: this.state.cooldowns[event.ticker] }
      });
      return this.result(true, admission.reason ?? 'ENTRY_SKIPPED', `Entry skipped: ${admission.reason}.`, commands);
    }
    return this.result(true, 'ENTRY_SUBMITTED', 'Crossing admitted; one mock IOC buy submitted.', commands);
  }

  private admitEntry(
    ticker: string,
    gameId: string,
    trade: TradeEvent,
    now: number,
    commands: EngineCommand[]
  ): { entered: boolean; reason?: string } {
    if (this.state.mode !== 'LIVE') return { entered: false, reason: 'MODE_NOT_LIVE' };
    if (this.state.riskHalted) return { entered: false, reason: 'RISK_HALTED' };
    if (this.state.recoveryRequired) return { entered: false, reason: 'RECOVERY_RESUME_REQUIRED' };
    if (this.activeBuyOrderFor(ticker)) return { entered: false, reason: 'ACTIVE_INTENT' };
    if (this.state.positions[ticker]?.qty) return { entered: false, reason: 'ACTIVE_POSITION' };
    if (this.activeSellOrderFor(ticker)) return { entered: false, reason: 'ACTIVE_EXIT' };
    if (now < (this.state.cooldowns[ticker] ?? 0)) return { entered: false, reason: 'COOLDOWN' };

    const book = this.freshBook(ticker, now);
    if (!book) return { entered: false, reason: 'BOOK_MISSING_OR_STALE' };

    const bestAsk = bestBuyingAsk(book);
    if (bestAsk === undefined) return { entered: false, reason: 'NO_ELIGIBLE_ASK' };
    if (bestAsk > ENTRY_PRICE_CAP) return { entered: false, reason: 'ASK_ABOVE_LIMIT' };

    const plan = this.planEntry(ticker, gameId);
    if (plan.qty < 1) return { entered: false, reason: plan.reason ?? 'INSUFFICIENT_CAPACITY' };

    // Depth guard: planned quantity must be fully covered by qualifying YES
    // depth. We skip rather than shrinking quantity solely for this guard.
    const exitFloor = yesExitFloor(book);
    if (exitFloor === undefined || qualifyingYesDepth(book, exitFloor) < plan.qty) {
      return { entered: false, reason: 'INSUFFICIENT_EXIT_DEPTH' };
    }
    void trade;

    if (this.state.day.filledBuysToday + this.pendingEntrySlots() + 1 > this.state.config.maxFilledBuyOrdersPerDay) {
      return { entered: false, reason: 'QUOTA_100' };
    }
    if (this.openSlots() + 1 > this.state.config.maxContractSlots) {
      return { entered: false, reason: 'SLOTS_20' };
    }

    const perContractReserve = ENTRY_PRICE_CAP + this.state.config.feeCentsPerContract;
    const reservedCents = plan.qty * perContractReserve;
    const orderId = this.nextOrderId();
    const intentId = this.nextIntentId();
    const entryBook = cloneBook(book);
    const order: OrderRecord = {
      intentId,
      orderId,
      side: 'BUY',
      ticker,
      gameId,
      qty: plan.qty,
      limitPriceCents: ENTRY_PRICE_CAP,
      reservedCents,
      status: 'PENDING',
      filledQty: 0,
      filledCostCents: 0,
      filledFeeCents: 0,
      fillIds: [],
      pendingSlot: true,
      createdAtMs: now,
      entryBook
    };
    this.state.orders[orderId] = order;

    const command: EngineCommand = {
      commandId: this.nextCommandId(),
      type: 'SUBMIT_BUY',
      side: 'BUY',
      atMs: now,
      orderId,
      ticker,
      gameId,
      qty: plan.qty,
      limitPriceCents: ENTRY_PRICE_CAP,
      book: entryBook
    };
    this.emitCommand(command, commands, `Submit guarded IOC BUY ${plan.qty} ${ticker} @<=80c; reserve ${reservedCents}c.`);
    this.dispatch(command, order, now, commands);
    return { entered: true };
  }

  private planEntry(ticker: string, gameId: string): EntryPlan {
    void ticker;
    const perContract = ENTRY_PRICE_CAP + this.state.config.feeCentsPerContract;
    const perBuyLimit = maxBuyLimitForDay(this.state.baselines.D_cents);
    const freeCash = this.state.cashCents - this.pendingBuyReservations();
    const pendingGross = this.pendingBuyReservations();
    const grossRemaining =
      this.state.config.dailyGrossSpendCapCents - this.state.day.grossBuySpendTodayCents - pendingGross;
    const totalRemaining = this.state.config.totalExposureCapCents - this.totalExposure();
    const gameRemaining = this.state.config.perGameExposureCapCents - this.gameExposure(gameId);

    const limits: Array<{ code: string; max: number }> = [
      { code: 'PER_ORDER_BUDGET', max: Math.floor(perBuyLimit / perContract) },
      { code: 'FREE_CASH', max: Math.floor(freeCash / perContract) },
      { code: 'DAILY_GROSS_CAP', max: Math.floor(grossRemaining / perContract) },
      { code: 'TOTAL_EXPOSURE_CAP', max: Math.floor(totalRemaining / perContract) },
      { code: 'GAME_EXPOSURE_CAP', max: Math.floor(gameRemaining / perContract) }
    ];
    let qty = Number.POSITIVE_INFINITY;
    for (const limit of limits) qty = Math.min(qty, limit.max);
    if (!Number.isFinite(qty) || qty < 1) {
      const binding = limits.find((limit) => limit.max < 1);
      return { qty: 0, reason: binding?.code ?? 'INSUFFICIENT_CAPACITY' };
    }
    return { qty: Math.floor(qty) };
  }

  // -------------------------------------------------------------------------
  // Book ingestion and exit evaluation
  // -------------------------------------------------------------------------

  private ingestBook(event: BookEvent, now: number, commands: EngineCommand[]): EventResult {
    const invalid = this.validateStreamEvent(event, now, 'book');
    if (invalid) return invalid;
    const contract = this.resolveContract(event.ticker, undefined);
    if (!contract.ok) return this.reject(contract.code!, contract.message!, event.ticker);
    if (this.state.seenBookIds[event.id]) {
      return this.reject('DUPLICATE_BOOK', `Book ${event.id} was already processed.`, event.ticker);
    }
    if (now - event.executedAtMs > this.state.config.maxBookAgeMs) {
      return this.reject(
        'STALE_BOOK',
        `Book age ${now - event.executedAtMs}ms exceeds ${this.state.config.maxBookAgeMs}ms.`,
        event.ticker
      );
    }
    const streamKey = `book:${event.ticker}`;
    const stream = this.state.streams[streamKey] ?? { lastSeq: 0, lastExecutedAtMs: 0 };
    if (event.seq <= stream.lastSeq) {
      return this.reject('OUT_OF_ORDER_BOOK', `Book seq ${event.seq} is not after ${stream.lastSeq}.`, event.ticker);
    }
    if (event.executedAtMs < stream.lastExecutedAtMs) {
      return this.reject('OUT_OF_ORDER_BOOK', `Book executedAtMs moved backwards for ${event.ticker}.`, event.ticker);
    }

    const stored: StoredBook = {
      id: event.id,
      ticker: event.ticker,
      seq: event.seq,
      executedAtMs: event.executedAtMs,
      receivedAtMs: event.receivedAtMs,
      yesBids: normalizeLevels(event.yesBids),
      noBids: normalizeLevels(event.noBids)
    };
    this.state.seenBookIds[event.id] = true;
    this.state.streams[streamKey] = {
      lastSeq: event.seq,
      lastExecutedAtMs: event.executedAtMs,
      lastId: event.id
    };
    this.state.books[event.ticker] = stored;
    this.state.lastNowMs = now;
    this.audit('EVENT', 'BOOK_ACCEPTED', `Book ${event.id} accepted for ${event.ticker}.`, {
      ticker: event.ticker,
      gameId: contract.meta!.gameId,
      data: { seq: event.seq, executedAtMs: event.executedAtMs }
    });

    const position = this.state.positions[event.ticker];
    if (position) {
      this.maybeEvaluateExit(position, now, commands);
    }
    return this.result(true, 'BOOK_ACCEPTED', 'Book accepted.', commands);
  }

  private maybeEvaluateExit(position: PositionState, now: number, commands: EngineCommand[]): void {
    if (position.qty <= 0) return;

    if (!position.stopLatched) {
      const book = this.freshBook(position.ticker, now);
      if (!book) {
        this.audit('DECISION', 'EXIT_BLOCKED_STALE', `Exit valuation skipped for ${position.ticker}: no fresh book.`, {
          ticker: position.ticker,
          gameId: position.gameId
        });
        return;
      }
      if (!Number.isFinite(position.bEntryCents) || position.bEntryCents <= 0) {
        this.audit('ERROR', 'EXIT_BLOCKED_NO_REFERENCE', `Exit blocked for ${position.ticker}: missing B_entry.`, {
          ticker: position.ticker,
          gameId: position.gameId
        });
        return;
      }
      if (!isBelowStop(book, position.qty, position.bEntryCents)) {
        return;
      }
      position.stopLatched = true;
      position.exitState = 'LATCHED';
      const bNow = bValue(book, position.qty);
      this.audit('DECISION', 'EXIT_TRIGGERED', `B(${position.qty}) ${bNow} < B_entry ${position.bEntryCents}; stop latched for ${position.ticker}.`, {
        ticker: position.ticker,
        gameId: position.gameId,
        data: { bEntryCents: position.bEntryCents, bNow, qty: position.qty }
      });
    }

    if (this.state.mode !== 'LIVE' && this.state.mode !== 'EXIT_ONLY') {
      this.audit('DECISION', 'EXIT_BLOCKED_MODE', `Exit remains latched but ${this.state.mode} permits no sell.`, {
        ticker: position.ticker,
        gameId: position.gameId,
        data: { mode: this.state.mode }
      });
      return;
    }
    if (this.activeSellOrderFor(position.ticker)) {
      return;
    }
    if (position.sellRetryAtMs !== undefined && now < position.sellRetryAtMs) {
      this.audit('DECISION', 'EXIT_RETRY_WAIT', `Exit retry for ${position.ticker} waits until ${position.sellRetryAtMs}.`, {
        ticker: position.ticker,
        data: { now, retryAtMs: position.sellRetryAtMs }
      });
      return;
    }

    const book = this.freshBook(position.ticker, now);
    if (!book) {
      this.audit('DECISION', 'EXIT_BLOCKED_STALE', `No sell submitted for ${position.ticker}: stale/missing book.`, {
        ticker: position.ticker,
        gameId: position.gameId
      });
      return;
    }
    const best = bestYesBid(book);
    if (best === undefined) {
      this.audit('DECISION', 'EXIT_BLOCKED_NO_BIDS', `No sell submitted for ${position.ticker}: fresh book has no YES bids.`, {
        ticker: position.ticker,
        gameId: position.gameId
      });
      return;
    }
    const limit = Math.max(1, best - 2);
    const orderId = this.nextOrderId();
    const order: OrderRecord = {
      intentId: this.nextIntentId(),
      orderId,
      side: 'SELL',
      ticker: position.ticker,
      gameId: position.gameId,
      qty: position.qty,
      limitPriceCents: limit,
      reservedCents: 0,
      status: 'PENDING',
      filledQty: 0,
      filledCostCents: 0,
      filledFeeCents: 0,
      fillIds: [],
      pendingSlot: false,
      createdAtMs: now
    };
    this.state.orders[orderId] = order;
    position.exitState = 'SELL_PENDING';
    position.sellOrderId = orderId;
    position.sellRetryAtMs = undefined;

    const command: EngineCommand = {
      commandId: this.nextCommandId(),
      type: 'SUBMIT_SELL',
      side: 'SELL',
      atMs: now,
      orderId,
      ticker: position.ticker,
      gameId: position.gameId,
      qty: position.qty,
      limitPriceCents: limit,
      book: cloneBook(book)
    };
    this.emitCommand(command, commands, `Submit latched IOC SELL ${position.qty} ${position.ticker} @>=${limit}c.`);
    this.dispatch(command, order, now, commands);
  }

  // -------------------------------------------------------------------------
  // Fills and outcomes
  // -------------------------------------------------------------------------

  private applyFill(
    fill: FillEvent,
    now: number,
    commands: EngineCommand[]
  ): { accepted: boolean; code: string; message: string } {
    if (!fill.fillId || !fill.orderId) {
      return this.fillResult(false, 'INVALID_FILL', 'Fill requires fillId and orderId.', fill);
    }
    if (!Number.isInteger(fill.qty) || fill.qty <= 0 || !Number.isInteger(fill.feeCents) || fill.feeCents < 0) {
      return this.fillResult(false, 'INVALID_FILL', 'Fill quantity/fee must be non-negative integers.', fill);
    }
    if (!Number.isInteger(fill.priceCents) || fill.priceCents < 1 || fill.priceCents > 99) {
      return this.fillResult(false, 'INVALID_FILL', 'Fill price is outside the 1c-99c grid.', fill);
    }
    if (fill.executedAtMs > now) {
      return this.fillResult(false, 'FUTURE_TIMESTAMP', 'Fill execution timestamp is in the future.', fill);
    }
    if (this.state.seenFillIds[fill.fillId]) {
      this.audit('DECISION', 'DUPLICATE_FILL', `Fill ${fill.fillId} was already applied; state unchanged.`, {
        orderId: fill.orderId,
        data: { fillId: fill.fillId }
      });
      return { accepted: true, code: 'DUPLICATE_FILL', message: 'Duplicate fill ignored.' };
    }
    const order = this.state.orders[fill.orderId];
    if (!order) {
      this.audit('ERROR', 'FILL_UNKNOWN_ORDER', `Fill ${fill.fillId} references unknown order ${fill.orderId}.`, {
        orderId: fill.orderId,
        data: { fillId: fill.fillId }
      });
      return { accepted: false, code: 'FILL_UNKNOWN_ORDER', message: 'Fill references an unknown order.' };
    }
    if (order.side !== fill.side) {
      return this.fillResult(false, 'FILL_SIDE_MISMATCH', 'Fill side does not match order side.', fill);
    }
    if (order.status === 'TERMINAL') {
      this.audit('ERROR', 'LATE_FILL_AFTER_TERMINAL', `Fill ${fill.fillId} arrived after order ${order.orderId} was terminal; rejected.`, {
        ticker: order.ticker,
        orderId: order.orderId,
        data: { fillId: fill.fillId }
      });
      return { accepted: false, code: 'LATE_FILL_AFTER_TERMINAL', message: 'Late fill after terminal outcome requires manual reconciliation.' };
    }

    if (fill.side === 'BUY') {
      if (fill.priceCents > order.limitPriceCents) {
        return this.fillResult(false, 'FILL_ABOVE_LIMIT', 'Buy fill exceeds the 80c limit.', fill);
      }
      if (order.filledQty + fill.qty > order.qty) {
        return this.fillResult(false, 'OVERFILL_REJECTED', 'Buy fill would exceed order quantity.', fill);
      }
      const cost = fill.qty * fill.priceCents + fill.feeCents;
      if (cost > order.reservedCents) {
        return this.fillResult(false, 'FILL_EXCEEDS_RESERVATION', 'Buy fill exceeds the reserved debit.', fill);
      }
      if (this.state.cashCents - cost < 0) {
        return this.fillResult(false, 'CASH_FLOOR', 'Buy fill would take actual cash below zero.', fill);
      }
      const perContractReserve = ENTRY_PRICE_CAP + this.state.config.feeCentsPerContract;
      this.state.cashCents -= cost;
      order.reservedCents = Math.max(0, order.reservedCents - fill.qty * perContractReserve);
      order.filledQty += fill.qty;
      order.filledCostCents += fill.qty * fill.priceCents;
      order.filledFeeCents += fill.feeCents;
      order.fillIds.push(fill.fillId);
      order.status = order.status === 'UNKNOWN' ? 'UNKNOWN' : 'PARTIAL';
      this.state.seenFillIds[fill.fillId] = true;
      this.state.day.grossBuySpendTodayCents += cost;

      if (order.pendingSlot) {
        order.pendingSlot = false;
        this.state.day.filledBuysToday += 1;
        this.audit('DECISION', 'BUY_COUNTED', `First positive fill counts ${order.orderId} once; filled buys today ${this.state.day.filledBuysToday}.`, {
          ticker: order.ticker,
          gameId: order.gameId,
          orderId: order.orderId
        });
      }

      const entryBook = order.entryBook;
      if (!entryBook) {
        this.audit('ERROR', 'MISSING_ENTRY_BOOK', `Order ${order.orderId} has no persisted entry book.`, {
          ticker: order.ticker,
          orderId: order.orderId
        });
      } else {
        order.bEntryCents = bValue(entryBook, order.filledQty) ?? 0;
      }

      const existing = this.state.positions[order.ticker];
      if (!existing) {
        this.state.positions[order.ticker] = {
          ticker: order.ticker,
          gameId: order.gameId,
          qty: fill.qty,
          costBasisCents: cost,
          entryFeeCents: fill.feeCents,
          bEntryCents: order.bEntryCents ?? 0,
          stopLatched: false,
          exitState: 'NONE',
          openedAtMs: now,
          entryBook: cloneBook(entryBook ?? ephemeralEmptyBook(order.ticker, now))
        };
      } else {
        existing.qty += fill.qty;
        existing.costBasisCents += cost;
        existing.entryFeeCents += fill.feeCents;
        existing.bEntryCents = order.bEntryCents ?? existing.bEntryCents;
      }
      this.audit('EVENT', 'BUY_FILL_APPLIED', `Buy fill ${fill.fillId}: ${fill.qty}@${fill.priceCents}c fee ${fill.feeCents}c.`, {
        ticker: order.ticker,
        gameId: order.gameId,
        orderId: order.orderId,
        data: { fillId: fill.fillId, qty: fill.qty, priceCents: fill.priceCents, feeCents: fill.feeCents }
      });
      void commands;
      return { accepted: true, code: 'BUY_FILL_APPLIED', message: 'Buy fill applied.' };
    }

    // SELL
    const position = this.state.positions[order.ticker];
    if (!position) {
      this.audit('ERROR', 'SELL_NO_POSITION', `Sell fill ${fill.fillId} has no verified position.`, {
        ticker: order.ticker,
        orderId: order.orderId
      });
      return { accepted: false, code: 'SELL_NO_POSITION', message: 'Sell fill has no position.' };
    }
    if (fill.qty > position.qty) {
      this.audit('ERROR', 'OVERSELL_REJECTED', `Sell fill ${fill.fillId} qty ${fill.qty} exceeds owned ${position.qty}.`, {
        ticker: order.ticker,
        gameId: order.gameId,
        orderId: order.orderId,
        data: { fillId: fill.fillId, qty: fill.qty, ownedQty: position.qty }
      });
      return { accepted: false, code: 'OVERSELL_REJECTED', message: 'Sell fill exceeds verified bot-owned quantity.' };
    }
    if (fill.priceCents < order.limitPriceCents) {
      return this.fillResult(false, 'FILL_BELOW_SELL_LIMIT', 'Sell fill is below the IOC limit.', fill);
    }

    const proceeds = fill.qty * fill.priceCents - fill.feeCents;
    if (this.state.cashCents + proceeds < 0) {
      return this.fillResult(false, 'CASH_FLOOR', 'Sell fee would take cash below zero.', fill);
    }
    const beforeQty = position.qty;
    const beforeCost = position.costBasisCents;
    this.state.cashCents += proceeds;
    position.qty = beforeQty - fill.qty;
    position.costBasisCents =
      position.qty === 0 ? 0 : Math.floor((beforeCost * position.qty) / beforeQty);
    order.filledQty += fill.qty;
    order.filledCostCents += fill.qty * fill.priceCents;
    order.filledFeeCents += fill.feeCents;
    order.fillIds.push(fill.fillId);
    order.status = order.status === 'UNKNOWN' ? 'UNKNOWN' : 'PARTIAL';
    this.state.seenFillIds[fill.fillId] = true;

    if (position.qty === 0) {
      delete this.state.positions[position.ticker];
      this.state.cooldowns[position.ticker] = now + this.state.config.cooldownMs;
      this.audit('DECISION', 'POSITION_CLOSED', `Position ${position.ticker} fully sold; cooldown started.`, {
        ticker: position.ticker,
        gameId: position.gameId,
        orderId: order.orderId,
        data: { cooldownUntil: this.state.cooldowns[position.ticker] }
      });
    } else {
      position.stopLatched = true;
      position.exitState = 'SELL_PENDING';
      position.sellOrderId = order.orderId;
    }
    this.audit('EVENT', 'SELL_FILL_APPLIED', `Sell fill ${fill.fillId}: ${fill.qty}@${fill.priceCents}c fee ${fill.feeCents}c.`, {
      ticker: order.ticker,
      gameId: order.gameId,
      orderId: order.orderId,
      data: { fillId: fill.fillId, qty: fill.qty, priceCents: fill.priceCents, feeCents: fill.feeCents }
    });
    void commands;
    return { accepted: true, code: 'SELL_FILL_APPLIED', message: 'Sell fill applied.' };
  }

  private applyOrderOutcome(
    event: OrderOutcomeEvent,
    now: number,
    commands: EngineCommand[]
  ): { accepted: boolean; code: string; message: string } {
    void commands;
    const order = this.state.orders[event.orderId];
    if (!order) {
      return { accepted: false, code: 'UNKNOWN_ORDER', message: `Outcome references unknown order ${event.orderId}.` };
    }
    if (event.status !== 'TERMINAL' && event.status !== 'UNKNOWN') {
      return { accepted: false, code: 'INVALID_OUTCOME', message: 'Outcome status must be TERMINAL or UNKNOWN.' };
    }
    if (order.status === 'TERMINAL') {
      this.audit('DECISION', 'DUPLICATE_OUTCOME', `Order ${order.orderId} is already terminal; outcome ignored.`, {
        ticker: order.ticker,
        orderId: order.orderId
      });
      return { accepted: true, code: 'DUPLICATE_OUTCOME', message: 'Duplicate terminal outcome ignored.' };
    }

    if (event.status === 'UNKNOWN') {
      const wasUnknown = order.status === 'UNKNOWN';
      order.status = 'UNKNOWN';
      order.lastOutcome = event.reason ?? 'UNKNOWN';
      if (order.side === 'SELL') {
        const position = this.state.positions[order.ticker];
        if (position) {
          position.exitState = 'SELL_UNKNOWN';
          position.sellOrderId = order.orderId;
        }
      }
      this.audit('DECISION', wasUnknown ? 'ORDER_UNKNOWN_IDEMPOTENT' : 'ORDER_UNKNOWN', `Order ${order.orderId} is UNKNOWN; reservations and obligations retained.`, {
        ticker: order.ticker,
        gameId: order.gameId,
        orderId: order.orderId,
        data: { reason: event.reason, reservationCents: order.reservedCents }
      });
      return {
        accepted: true,
        code: wasUnknown ? 'ORDER_UNKNOWN_IDEMPOTENT' : 'ORDER_UNKNOWN',
        message: 'Order left UNKNOWN; reservation retained and re-entry blocked.'
      };
    }

    order.status = 'TERMINAL';
    order.lastOutcome = event.reason ?? 'TERMINAL';

    if (order.side === 'BUY') {
      const released = order.reservedCents;
      order.reservedCents = 0;
      order.pendingSlot = false;
      if (order.filledQty === 0) {
        this.state.cooldowns[order.ticker] = now + this.state.config.cooldownMs;
        this.audit('DECISION', 'ZERO_FILL', `Order ${order.orderId} terminal with zero fill; unused slot released and cooldown started.`, {
          ticker: order.ticker,
          gameId: order.gameId,
          orderId: order.orderId,
          data: { releasedReservationCents: released, cooldownUntil: this.state.cooldowns[order.ticker] }
        });
      } else {
        this.audit('DECISION', 'BUY_TERMINAL', `Order ${order.orderId} terminal after ${order.filledQty} filled; remaining reservation ${released}c released.`, {
          ticker: order.ticker,
          gameId: order.gameId,
          orderId: order.orderId,
          data: { releasedReservationCents: released, filledQty: order.filledQty }
        });
      }
    } else {
      const position = this.state.positions[order.ticker];
      if (position) {
        position.exitState = 'LATCHED';
        position.sellOrderId = undefined;
        position.sellRetryAtMs = now + this.state.config.exitRetryDelayMs;
        this.audit('DECISION', 'SELL_TERMINAL_PARTIAL', `Sell order ${order.orderId} terminal; ${position.qty} remain latched; retry after ${position.sellRetryAtMs}.`, {
          ticker: order.ticker,
          gameId: order.gameId,
          orderId: order.orderId,
          data: { remainingQty: position.qty, retryAtMs: position.sellRetryAtMs }
        });
      }
    }
    this.audit('DECISION', 'ORDER_TERMINAL', `Order ${order.orderId} terminal: ${event.reason ?? 'TERMINAL'}.`, {
      ticker: order.ticker,
      gameId: order.gameId,
      orderId: order.orderId
    });
    return { accepted: true, code: 'ORDER_TERMINAL', message: 'Terminal outcome applied.' };
  }

  // -------------------------------------------------------------------------
  // Dispatch and adapter application
  // -------------------------------------------------------------------------

  private dispatch(
    command: EngineCommand,
    order: OrderRecord,
    now: number,
    commands: EngineCommand[]
  ): void {
    if (
      !this.adapter ||
      (command.type !== 'SUBMIT_BUY' && command.type !== 'SUBMIT_SELL')
    ) {
      return;
    }
    const result: AdapterResult = this.adapter.submit({
      command,
      book: command.book,
      position: this.state.positions[command.ticker],
      config: this.state.config
    });
    this.applyAdapterResult(order, result, now, commands);
  }

  private applyAdapterResult(
    order: OrderRecord,
    result: AdapterResult,
    now: number,
    commands: EngineCommand[]
  ): void {
    for (const spec of result.fills) {
      const fill: FillEvent = {
        fillId: spec.fillId || `FILL-${order.orderId}-${order.fillIds.length + 1}`,
        orderId: order.orderId,
        side: order.side,
        qty: spec.qty,
        priceCents: spec.priceCents,
        feeCents: spec.feeCents,
        executedAtMs: spec.executedAtMs,
        receivedAtMs: Math.max(spec.executedAtMs, now)
      };
      const applied = this.applyFill(fill, now, commands);
      if (!applied.accepted) {
        this.audit('ERROR', 'ADAPTER_FILL_REJECTED', `Adapter fill rejected: ${applied.code}.`, {
          ticker: order.ticker,
          orderId: order.orderId,
          data: { fillId: spec.fillId }
        });
      }
    }
    if (result.outcome) {
      this.applyOrderOutcome(
        {
          orderId: order.orderId,
          status: result.outcome.status,
          reason: result.outcome.reason,
          executedAtMs: result.outcome.atMs,
          receivedAtMs: Math.max(result.outcome.atMs, now)
        },
        now,
        commands
      );
    }
  }

  // -------------------------------------------------------------------------
  // Operator helpers
  // -------------------------------------------------------------------------

  private cancelPendingBuys(reason: string, now: number, commands: EngineCommand[]): void {
    for (const order of Object.values(this.state.orders)) {
      if (order.side === 'BUY' && order.status !== 'TERMINAL') {
        this.requestCancel(order, reason, now, commands);
      }
    }
  }

  private cancelOpenOrders(reason: string, now: number, commands: EngineCommand[]): void {
    for (const order of Object.values(this.state.orders)) {
      if (order.status !== 'TERMINAL') {
        this.requestCancel(order, reason, now, commands);
      }
    }
  }

  private requestCancel(
    order: OrderRecord,
    reason: string,
    now: number,
    commands: EngineCommand[]
  ): void {
    if (order.cancelRequested || order.status === 'TERMINAL') return;
    if (this.state.mode === 'OFF' || this.state.mode === 'DEMO') {
      this.audit('DECISION', 'CANCEL_BLOCKED_MODE', `Cancellation of ${order.orderId} blocked in ${this.state.mode}.`, {
        ticker: order.ticker,
        orderId: order.orderId,
        data: { reason }
      });
      return;
    }
    order.cancelRequested = true;
    const type = order.status === 'UNKNOWN' ? 'RECONCILE_ORDER' : 'CANCEL_ORDER';
    const command: EngineCommand = {
      commandId: this.nextCommandId(),
      type,
      atMs: now,
      orderId: order.orderId,
      ticker: order.ticker,
      side: order.side,
      reason
    };
    this.emitCommand(
      command,
      commands,
      `${type === 'RECONCILE_ORDER' ? 'Reconcile' : 'Cancel'} ${order.orderId} (${reason}); reservations retained until confirmation.`
    );
  }

  // -------------------------------------------------------------------------
  // Validation / arithmetic helpers
  // -------------------------------------------------------------------------

  private validateStreamEvent(
    event: { id: string; ticker: string; seq: number; executedAtMs: number; receivedAtMs: number },
    now: number,
    kind: 'trade' | 'book'
  ): EventResult | null {
    if (!event.id || !event.ticker) {
      return this.reject('INVALID_EVENT', `${kind} event requires id and ticker.`, event.ticker);
    }
    if (!Number.isInteger(event.seq) || event.seq < 0) {
      return this.reject('INVALID_EVENT', `${kind} seq must be a non-negative integer.`, event.ticker);
    }
    if (!Number.isInteger(event.executedAtMs) || !Number.isInteger(event.receivedAtMs)) {
      return this.reject('INVALID_EVENT', `${kind} timestamps must be integers.`, event.ticker);
    }
    if (event.executedAtMs > now) {
      return this.reject('FUTURE_TIMESTAMP', `${kind} execution timestamp is in the future.`, event.ticker);
    }
    if (event.executedAtMs > event.receivedAtMs) {
      return this.reject('INVALID_EVENT', `${kind} executedAtMs cannot be after receivedAtMs.`, event.ticker);
    }
    return null;
  }

  private resolveContract(ticker: string, gameId?: string): ContractResolution {
    const existing = this.state.contracts[ticker];
    if (existing) {
      if (gameId && gameId !== existing.gameId) {
        return {
          ok: false,
          code: 'GAME_MISMATCH',
          message: `Ticker ${ticker} is mapped to ${existing.gameId}, not ${gameId}.`
        };
      }
      return { ok: true, meta: existing };
    }
    if (!gameId) {
      return {
        ok: false,
        code: 'UNKNOWN_TICKER',
        message: `Ticker ${ticker} is not registered; register a canonical game mapping first.`
      };
    }
    const meta: ContractMeta = { ticker, gameId };
    this.state.contracts[ticker] = meta;
    return { ok: true, meta };
  }

  private freshBook(ticker: string, now: number): StoredBook | undefined {
    const book = this.state.books[ticker];
    if (!book) return undefined;
    if (book.executedAtMs > now) return undefined;
    if (now - book.executedAtMs > this.state.config.maxBookAgeMs) return undefined;
    return book;
  }

  private activeBuyOrderFor(ticker: string): OrderRecord | undefined {
    return Object.values(this.state.orders).find(
      (order) => order.ticker === ticker && order.side === 'BUY' && order.status !== 'TERMINAL'
    );
  }

  private activeSellOrderFor(ticker: string): OrderRecord | undefined {
    return Object.values(this.state.orders).find(
      (order) => order.ticker === ticker && order.side === 'SELL' && order.status !== 'TERMINAL'
    );
  }

  private pendingEntrySlots(): number {
    return Object.values(this.state.orders).filter(
      (order) => order.side === 'BUY' && order.status !== 'TERMINAL' && order.pendingSlot
    ).length;
  }

  private openSlots(): number {
    const tickers = new Set<string>();
    for (const position of Object.values(this.state.positions)) {
      if (position.qty > 0) tickers.add(position.ticker);
    }
    for (const order of Object.values(this.state.orders)) {
      if (order.side === 'BUY' && order.status !== 'TERMINAL') tickers.add(order.ticker);
    }
    return tickers.size;
  }

  private pendingBuyReservations(): number {
    return Object.values(this.state.orders)
      .filter((order) => order.side === 'BUY' && order.status !== 'TERMINAL')
      .reduce((sum, order) => sum + order.reservedCents, 0);
  }

  private totalExposure(): number {
    let total = this.pendingBuyReservations();
    for (const position of Object.values(this.state.positions)) {
      total += position.costBasisCents;
    }
    return total;
  }

  private gameExposure(gameId: string): number {
    let total = 0;
    for (const position of Object.values(this.state.positions)) {
      if (position.gameId === gameId) total += position.costBasisCents;
    }
    for (const order of Object.values(this.state.orders)) {
      if (order.side === 'BUY' && order.status !== 'TERMINAL' && order.gameId === gameId) {
        total += order.reservedCents;
      }
    }
    return total;
  }

  private verifiedDailyLoss(): number {
    const L = this.state.netLiquidationCents;
    if (L === null) return 0;
    return Math.max(
      0,
      this.state.baselines.E0_cents + this.state.externalNetFlowCents - this.state.cashCents - L
    );
  }

  private nextOrderId(): string {
    return `ORD-${String(this.state.next.order++).padStart(4, '0')}`;
  }

  private nextIntentId(): string {
    return `INT-${String(this.state.next.intent++).padStart(4, '0')}`;
  }

  private nextCommandId(): string {
    return `CMD-${String(this.state.next.command++).padStart(4, '0')}`;
  }

  private emitCommand(command: EngineCommand, commands: EngineCommand[], message: string): void {
    commands.push(command);
    this.audit('COMMAND', command.type, message, {
      ticker: command.ticker,
      orderId: command.orderId,
      data: {
        type: command.type,
        commandId: command.commandId,
        qty: 'qty' in command ? command.qty : undefined,
        limitPriceCents: 'limitPriceCents' in command ? command.limitPriceCents : undefined,
        reason: 'reason' in command ? command.reason : undefined
      }
    });
  }

  private reject(code: string, message: string, ticker?: string): EventResult {
    this.audit('DECISION', code, message, { ticker });
    return this.result(false, code, message, []);
  }

  private fillResult(
    accepted: boolean,
    code: string,
    message: string,
    fill: FillEvent
  ): { accepted: boolean; code: string; message: string } {
    this.audit(accepted ? 'DECISION' : 'ERROR', code, message, {
      orderId: fill.orderId,
      data: { fillId: fill.fillId }
    });
    return { accepted, code, message };
  }

  private result(
    accepted: boolean,
    code: string,
    message: string,
    commands: EngineCommand[]
  ): EventResult {
    return { accepted, code, message, commands };
  }

  private audit(
    kind: AuditKind,
    code: string,
    message: string,
    extra: {
      atMs?: number;
      ticker?: string;
      gameId?: string;
      orderId?: string;
      data?: Record<string, unknown>;
    } = {}
  ): void {
    const entry: AuditEntry = {
      seq: this.state.next.audit++,
      atMs: extra.atMs ?? this.clock.now(),
      kind,
      code,
      message
    };
    if (extra.ticker !== undefined) entry.ticker = extra.ticker;
    if (extra.gameId !== undefined) entry.gameId = extra.gameId;
    if (extra.orderId !== undefined) entry.orderId = extra.orderId;
    if (extra.data !== undefined) entry.data = extra.data;
    this.state.audit.push(entry);
  }
}

function cloneBook(book: StoredBook): StoredBook {
  return {
    id: book.id,
    ticker: book.ticker,
    seq: book.seq,
    executedAtMs: book.executedAtMs,
    receivedAtMs: book.receivedAtMs,
    yesBids: book.yesBids.map(([price, qty]) => [price, qty]),
    noBids: book.noBids.map(([price, qty]) => [price, qty])
  };
}

function ephemeralEmptyBook(ticker: string, atMs: number): StoredBook {
  return {
    id: `EMPTY-${ticker}-${atMs}`,
    ticker,
    seq: 0,
    executedAtMs: atMs,
    receivedAtMs: atMs,
    yesBids: [],
    noBids: []
  };
}

// Re-export useful helpers for the replay runner and tests without duplicating
// imports everywhere.
export { createInitialState, utcDay };
export type { EngineState };
