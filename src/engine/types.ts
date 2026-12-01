/**
 * Shared domain types for the Kairos candidate simulation.
 *
 * All money is integer cents. All quantities are whole contracts. Prices live
 * on a 1-cent grid. The profile deliberately mirrors the assessment's mock
 * values and is not a production exchange contract.
 */

export type Mode = 'LIVE' | 'EXIT_ONLY' | 'OFF' | 'DEMO' | 'STOPPING';
export type Side = 'BUY' | 'SELL';
export type OrderStatus = 'PENDING' | 'PARTIAL' | 'UNKNOWN' | 'TERMINAL';
export type ExitState = 'NONE' | 'LATCHED' | 'SELL_PENDING' | 'SELL_UNKNOWN' | 'CLOSED';

export interface ProfileConfig {
  /** Frozen daily opening cash D. */
  openingCashCents: number;
  /** Frozen daily opening equity E0. */
  openingEquityCents: number;
  /** Initial 1%-of-D per-buy allocation (also recomputed from frozen D). */
  maxBuyDebitCents: number;
  /** 5%-of-E0 verified-loss halt threshold. */
  lossHaltCents: number;
  /** 20%-of-E0 aggregate exposure cap. */
  totalExposureCapCents: number;
  /** 2%-of-E0 per-game exposure cap. */
  perGameExposureCapCents: number;
  /** Maximum simultaneous position/intent slots. */
  maxContractSlots: number;
  /** Maximum distinct filled buy orders per UTC day. */
  maxFilledBuyOrdersPerDay: number;
  /** Signal arm lifetime. */
  armWindowMs: number;
  /** Cooldown after skip / unsuccessful attempt / closed position. */
  cooldownMs: number;
  /** Maximum accepted trade age at ingestion. */
  maxTradeAgeMs: number;
  /** Maximum accepted book age for entry or exit valuation. */
  maxBookAgeMs: number;
  /** Deterministic mock fee, charged per filled contract per side. */
  feeCentsPerContract: number;
  /**
   * Assessment assumption: the brief names "remaining gross daily spending"
   * but does not publish a separate number. We freeze it at
   * maxBuyDebit * maxContractSlots ($100), which equals the 20% E0 cap.
   * Documented in README and design notes.
   */
  dailyGrossSpendCapCents: number;
  /** Minimum wait before retrying an exit after terminal reconciliation. */
  exitRetryDelayMs: number;
}

export interface ContractMeta {
  ticker: string;
  gameId: string;
  label?: string;
}

/** [priceCents, quantity] */
export type PriceLevel = [number, number];

export interface StoredBook {
  id: string;
  ticker: string;
  seq: number;
  executedAtMs: number;
  receivedAtMs: number;
  yesBids: PriceLevel[];
  noBids: PriceLevel[];
}

export interface ArmState {
  armedAtMs: number;
  armedPriceCents: number;
  tradeId: string;
}

export interface DayState {
  dayUtc: string;
  filledBuysToday: number;
  grossBuySpendTodayCents: number;
}

export interface Baselines {
  /** Frozen opening cash D for the current UTC day. */
  D_cents: number;
  /** Frozen opening equity E0 for the current UTC day. */
  E0_cents: number;
}

export interface OrderRecord {
  intentId: string;
  orderId: string;
  side: Side;
  ticker: string;
  gameId: string;
  qty: number;
  limitPriceCents: number;
  /** Remaining maximum buy debit reservation (buy orders only). */
  reservedCents: number;
  status: OrderStatus;
  filledQty: number;
  filledCostCents: number;
  filledFeeCents: number;
  fillIds: string[];
  /** True until a positive fill or terminal outcome resolves this intent. */
  pendingSlot: boolean;
  createdAtMs: number;
  /** Immutable fresh pre-submission book used for B_entry. */
  entryBook?: StoredBook;
  /** B_entry(q) for the actual filled quantity. */
  bEntryCents?: number;
  cancelRequested?: boolean;
  lastOutcome?: string;
  sellRetryAtMs?: number;
}

export interface PositionState {
  ticker: string;
  gameId: string;
  qty: number;
  /** Remaining verified entry cost including entry fees. */
  costBasisCents: number;
  entryFeeCents: number;
  /** Original B_entry reference. Never replaced by a rebound or save/load. */
  bEntryCents: number;
  stopLatched: boolean;
  exitState: ExitState;
  openedAtMs: number;
  entryBook: StoredBook;
  sellOrderId?: string;
  sellRetryAtMs?: number;
}

export interface StreamState {
  lastSeq: number;
  lastExecutedAtMs: number;
  lastId?: string;
}

export type AuditKind = 'EVENT' | 'DECISION' | 'COMMAND' | 'STATE' | 'ERROR';

export interface AuditEntry {
  seq: number;
  atMs: number;
  kind: AuditKind;
  code: string;
  message: string;
  ticker?: string;
  gameId?: string;
  orderId?: string;
  data?: Record<string, unknown>;
}

export interface EngineState {
  schemaVersion: 1;
  config: ProfileConfig;
  mode: Mode;
  riskHalted: boolean;
  /** A loaded state must be explicitly resumed before new entries. */
  recoveryRequired: boolean;
  day: DayState;
  baselines: Baselines;
  /** Actual cash C. Reservations encumber it but do not debit it again. */
  cashCents: number;
  /** Cumulative external net allocated flow F. */
  externalNetFlowCents: number;
  /** Conservative fixture-supplied net liquidation value L. */
  netLiquidationCents: number | null;
  contracts: Record<string, ContractMeta>;
  books: Record<string, StoredBook>;
  streams: Record<string, StreamState>;
  lastPrices: Record<string, number>;
  arms: Record<string, ArmState>;
  cooldowns: Record<string, number>;
  orders: Record<string, OrderRecord>;
  positions: Record<string, PositionState>;
  seenTradeIds: Record<string, true>;
  seenBookIds: Record<string, true>;
  seenFillIds: Record<string, true>;
  audit: AuditEntry[];
  next: {
    order: number;
    intent: number;
    command: number;
    audit: number;
    fill: number;
  };
  lastNowMs: number;
}

// ---------------------------------------------------------------------------
// Inbound local events
// ---------------------------------------------------------------------------

export interface TradeEvent {
  id: string;
  ticker: string;
  gameId?: string;
  seq: number;
  executedAtMs: number;
  receivedAtMs: number;
  priceCents: number;
}

export interface BookEvent {
  id: string;
  ticker: string;
  seq: number;
  executedAtMs: number;
  receivedAtMs: number;
  yesBids: PriceLevel[];
  noBids: PriceLevel[];
}

export interface FillEvent {
  fillId: string;
  orderId: string;
  side: Side;
  qty: number;
  priceCents: number;
  feeCents: number;
  executedAtMs: number;
  receivedAtMs: number;
}

export type OrderOutcomeStatus = 'TERMINAL' | 'UNKNOWN';

export interface OrderOutcomeEvent {
  id?: string;
  orderId: string;
  status: OrderOutcomeStatus;
  reason?: string;
  executedAtMs?: number;
  receivedAtMs: number;
}

export type OperatorAction = 'PAUSE' | 'STOP' | 'RESUME';

export interface OperatorActionEvent {
  id?: string;
  action: OperatorAction;
  receivedAtMs: number;
}

export interface ValuationEvent {
  id?: string;
  /** Conservative net liquidation value supplied by a fixture. */
  netLiquidationCents: number;
  /** Optional cumulative external net allocated flow F override. */
  externalNetFlowCents?: number;
  receivedAtMs: number;
}

export type EngineEvent =
  | ({ type: 'trade' } & TradeEvent)
  | ({ type: 'book' } & BookEvent)
  | ({ type: 'fill' } & FillEvent)
  | ({ type: 'outcome' } & OrderOutcomeEvent)
  | ({ type: 'operator' } & OperatorActionEvent)
  | ({ type: 'valuation' } & ValuationEvent);

// ---------------------------------------------------------------------------
// Commands produced for inspection
// ---------------------------------------------------------------------------

export interface SubmitCommand {
  commandId: string;
  type: 'SUBMIT_BUY' | 'SUBMIT_SELL';
  side: Side;
  atMs: number;
  orderId: string;
  ticker: string;
  gameId: string;
  qty: number;
  limitPriceCents: number;
  book?: StoredBook;
}

export interface CancelCommand {
  commandId: string;
  type: 'CANCEL_ORDER' | 'RECONCILE_ORDER';
  atMs: number;
  orderId: string;
  ticker: string;
  side: Side;
  reason: string;
}

export type EngineCommand = SubmitCommand | CancelCommand;

export interface AdapterFillSpec {
  qty: number;
  priceCents: number;
  feeCents: number;
  executedAtMs: number;
  fillId: string;
}

export interface AdapterOutcomeSpec {
  status: OrderOutcomeStatus;
  reason?: string;
  atMs: number;
}

export interface AdapterResult {
  fills: AdapterFillSpec[];
  outcome?: AdapterOutcomeSpec | null;
}

export interface AdapterContext {
  command: SubmitCommand;
  book?: StoredBook;
  position?: PositionState;
  config: ProfileConfig;
}

export interface ExchangeAdapter {
  submit(context: AdapterContext): AdapterResult;
  cancel?(command: CancelCommand, context: { config: ProfileConfig }): AdapterResult;
}

export interface Clock {
  now(): number;
}

export interface EventResult {
  accepted: boolean;
  code: string;
  message: string;
  commands: EngineCommand[];
}

// ---------------------------------------------------------------------------
// Replay-exported UI view
// ---------------------------------------------------------------------------

export interface UiPosition {
  ticker: string;
  gameId: string;
  heldQty: number;
  costBasisCents: number;
  stopReferenceCents: number;
  stopLatched: boolean;
  exitState: ExitState;
  sellRetryAtMs?: number;
  openedAtMs: number;
}

export interface UiEntryBlock {
  ticker: string;
  reason: string;
  atMs: number;
}

export interface UiSnapshot {
  generatedAtMs: number;
  simulated: true;
  mode: Mode;
  riskHalted: boolean;
  recoveryRequired: boolean;
  dayUtc: string;
  filledBuysToday: number;
  maxFilledBuysPerDay: number;
  maxContractSlots: number;
  cash: {
    totalCents: number;
    reservedCents: number;
    freeCents: number;
  };
  heldQty: number;
  stopReferenceCents: number | null;
  exitState: ExitState | null;
  positions: UiPosition[];
  entryBlockReasons: UiEntryBlock[];
  lastCommands: Array<{
    atMs: number;
    type: string;
    message: string;
    ticker?: string;
    orderId?: string;
  }>;
}

export interface ReplayExport {
  schemaVersion: 1;
  scenario: string;
  generatedAtMs: number;
  view: UiSnapshot;
  state: EngineState;
  summary: {
    events: number;
    commands: number;
    entryBlocks: number;
  };
}
