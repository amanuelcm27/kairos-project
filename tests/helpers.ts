import { ScriptedExchangeAdapter } from '../src/adapters/scriptedExchange.js';
import { makeConfig } from '../src/engine/config.js';
import { KairosEngine } from '../src/engine/engine.js';
import { createInitialState } from '../src/engine/state.js';
import type {
  BookEvent,
  Clock,
  ContractMeta,
  EngineState,
  ExchangeAdapter,
  FillEvent,
  Mode,
  OrderOutcomeStatus,
  OrderRecord,
  PositionState,
  PriceLevel,
  ProfileConfig,
  StoredBook,
  TradeEvent
} from '../src/engine/types.js';

export const T0 = Date.UTC(2026, 0, 15, 14, 30, 0);

export class ManualClock implements Clock {
  private time: number;
  constructor(start: number = T0) {
    this.time = start;
  }
  now(): number {
    return this.time;
  }
  set(ms: number): void {
    this.time = ms;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

export const DEFAULT_CONTRACTS: ContractMeta[] = [
  { ticker: 'KX-A', gameId: 'GAME-A', label: 'Contract A' },
  { ticker: 'KX-B', gameId: 'GAME-B', label: 'Contract B' },
  { ticker: 'KX-C', gameId: 'GAME-C', label: 'Contract C' },
  { ticker: 'KX-A2', gameId: 'GAME-A', label: 'Contract A2 same game as A' }
];

export interface HarnessOptions {
  nowMs?: number;
  mode?: Mode;
  config?: Partial<ProfileConfig>;
  contracts?: ContractMeta[];
  adapter?: ExchangeAdapter;
  adapterOptions?: {
    defaultBehavior?: 'auto' | 'none';
    programs?: import('../src/adapters/scriptedExchange.js').AdapterProgram[];
  };
  seed?: (state: EngineState) => void;
  requireResume?: boolean;
  riskHalted?: boolean;
}

export interface Harness {
  engine: KairosEngine;
  clock: ManualClock;
  driver: Driver;
  adapter: ScriptedExchangeAdapter;
  config: ProfileConfig;
  contracts: ContractMeta[];
}

export function makeHarness(options: HarnessOptions = {}): Harness {
  const clock = new ManualClock(options.nowMs ?? T0);
  const config = makeConfig(options.config);
  const contracts = options.contracts ?? DEFAULT_CONTRACTS;
  const adapter =
    options.adapter ??
    new ScriptedExchangeAdapter({
      feeCentsPerContract: config.feeCentsPerContract,
      defaultBehavior: options.adapterOptions?.defaultBehavior ?? 'auto',
      programs: options.adapterOptions?.programs
    });

  let engine: KairosEngine;
  if (options.seed || options.riskHalted) {
    const state = createInitialState({
      nowMs: clock.now(),
      config,
      mode: options.mode,
      contracts
    });
    if (options.riskHalted) state.riskHalted = true;
    options.seed?.(state);
    engine = KairosEngine.fromState(state, { clock, adapter }, { requireResume: options.requireResume ?? false });
  } else {
    engine = KairosEngine.create(
      { nowMs: clock.now(), mode: options.mode, contracts, config },
      { clock, adapter }
    );
  }
  const driver = new Driver(engine, clock, contracts);
  return {
    engine,
    clock,
    driver,
    adapter: adapter as ScriptedExchangeAdapter,
    config,
    contracts
  };
}

export class Driver {
  private tradeSeq = new Map<string, number>();
  private bookSeq = new Map<string, number>();
  private fillSeq = 0;

  constructor(
    public readonly engine: KairosEngine,
    public readonly clock: ManualClock,
    private readonly contracts: ContractMeta[]
  ) {}

  gameId(ticker: string): string {
    const contract = this.contracts.find((candidate) => candidate.ticker === ticker);
    if (!contract) throw new Error(`Unknown ticker in driver: ${ticker}`);
    return contract.gameId;
  }

  async trade(
    ticker: string,
    priceCents: number,
    atMs: number,
    overrides: Partial<TradeEvent> = {}
  ): Promise<Awaited<ReturnType<KairosEngine['handleTrade']>>> {
    const seq = overrides.seq ?? (this.tradeSeq.get(ticker) ?? 0) + 1;
    if (overrides.seq === undefined) this.tradeSeq.set(ticker, seq);
    const event: TradeEvent = {
      id: `TR-${ticker}-${seq}`,
      ticker,
      gameId: this.gameId(ticker),
      seq,
      executedAtMs: atMs,
      receivedAtMs: atMs,
      priceCents,
      ...overrides
    };
    this.clock.set(Math.max(atMs, event.receivedAtMs));
    return this.engine.handleTrade(event);
  }

  async book(
    ticker: string,
    yesBids: PriceLevel[],
    noBids: PriceLevel[],
    atMs: number,
    overrides: Partial<BookEvent> = {}
  ): Promise<Awaited<ReturnType<KairosEngine['handleBook']>>> {
    const seq = overrides.seq ?? (this.bookSeq.get(ticker) ?? 0) + 1;
    if (overrides.seq === undefined) this.bookSeq.set(ticker, seq);
    const event: BookEvent = {
      id: `BK-${ticker}-${seq}`,
      ticker,
      seq,
      executedAtMs: atMs,
      receivedAtMs: atMs,
      yesBids,
      noBids,
      ...overrides
    };
    this.clock.set(Math.max(atMs, event.receivedAtMs));
    return this.engine.handleBook(event);
  }

  async fill(
    orderId: string,
    side: 'BUY' | 'SELL',
    qty: number,
    priceCents: number,
    feeCents: number,
    atMs: number,
    overrides: Partial<FillEvent> = {}
  ): Promise<Awaited<ReturnType<KairosEngine['handleFill']>>> {
    this.fillSeq += 1;
    const event: FillEvent = {
      fillId: `TEST-FILL-${this.fillSeq}`,
      orderId,
      side,
      qty,
      priceCents,
      feeCents,
      executedAtMs: atMs,
      receivedAtMs: atMs,
      ...overrides
    };
    this.clock.set(Math.max(atMs, event.receivedAtMs));
    return this.engine.handleFill(event);
  }

  async outcome(
    orderId: string,
    status: OrderOutcomeStatus,
    atMs: number,
    reason?: string
  ): Promise<Awaited<ReturnType<KairosEngine['handleOrderOutcome']>>> {
    this.clock.set(atMs);
    return this.engine.handleOrderOutcome({ orderId, status, reason, receivedAtMs: atMs });
  }

  async operator(
    action: 'PAUSE' | 'STOP' | 'RESUME',
    atMs: number
  ): Promise<Awaited<ReturnType<KairosEngine['handleOperator']>>> {
    this.clock.set(atMs);
    return this.engine.handleOperator({ action, receivedAtMs: atMs });
  }

  async valuation(
    netLiquidationCents: number,
    atMs: number,
    externalNetFlowCents?: number
  ): Promise<Awaited<ReturnType<KairosEngine['handleValuation']>>> {
    this.clock.set(atMs);
    return this.engine.handleValuation({ netLiquidationCents, externalNetFlowCents, receivedAtMs: atMs });
  }
}

/** Arm at a 79c observation and cross to 80c with a fresh book. */
export async function armAndCross(
  driver: Driver,
  ticker: string,
  atMs: number,
  options: {
    yesBids?: PriceLevel[];
    noBids?: PriceLevel[];
    lowPrice?: number;
    highPrice?: number;
    crossDelayMs?: number;
  } = {}
): Promise<{ low: Awaited<ReturnType<KairosEngine['handleTrade']>>; cross: Awaited<ReturnType<KairosEngine['handleTrade']>> }> {
  const yesBids = options.yesBids ?? [[79, 10]];
  const noBids = options.noBids ?? [[20, 10]];
  await driver.book(ticker, yesBids, noBids, atMs);
  const low = await driver.trade(ticker, options.lowPrice ?? 79, atMs + 1);
  const cross = await driver.trade(ticker, options.highPrice ?? 80, atMs + 1 + (options.crossDelayMs ?? 99));
  return { low, cross };
}

export function emptyBook(ticker: string, atMs = T0): StoredBook {
  return {
    id: `SEED-BOOK-${ticker}`,
    ticker,
    seq: 1,
    executedAtMs: atMs,
    receivedAtMs: atMs,
    yesBids: [[79, 10]],
    noBids: [[20, 10]]
  };
}

export function seedPosition(
  state: EngineState,
  input: {
    ticker: string;
    gameId: string;
    qty: number;
    costBasisCents?: number;
    bEntryCents?: number;
    stopLatched?: boolean;
    exitState?: PositionState['exitState'];
    sellRetryAtMs?: number;
    atMs?: number;
  }
): void {
  const atMs = input.atMs ?? T0;
  const book = emptyBook(input.ticker, atMs);
  state.contracts[input.ticker] = { ticker: input.ticker, gameId: input.gameId };
  state.books[input.ticker] = book;
  const position: PositionState = {
    ticker: input.ticker,
    gameId: input.gameId,
    qty: input.qty,
    costBasisCents: input.costBasisCents ?? input.qty * 81,
    entryFeeCents: input.qty,
    bEntryCents: input.bEntryCents ?? 79,
    stopLatched: input.stopLatched ?? false,
    exitState: input.exitState ?? 'NONE',
    openedAtMs: atMs,
    entryBook: book
  };
  if (input.sellRetryAtMs !== undefined) position.sellRetryAtMs = input.sellRetryAtMs;
  state.positions[input.ticker] = position;
}

export function seedBuyOrder(
  state: EngineState,
  input: {
    orderId: string;
    ticker: string;
    gameId: string;
    qty?: number;
    reservedCents?: number;
    status?: OrderRecord['status'];
    pendingSlot?: boolean;
    atMs?: number;
    entryBook?: StoredBook;
  }
): void {
  const atMs = input.atMs ?? T0;
  const book = input.entryBook ?? emptyBook(input.ticker, atMs);
  state.contracts[input.ticker] = { ticker: input.ticker, gameId: input.gameId };
  state.books[input.ticker] = book;
  const order: OrderRecord = {
    intentId: `SEED-INT-${input.orderId}`,
    orderId: input.orderId,
    side: 'BUY',
    ticker: input.ticker,
    gameId: input.gameId,
    qty: input.qty ?? 6,
    limitPriceCents: 80,
    reservedCents: input.reservedCents ?? (input.qty ?? 6) * 81,
    status: input.status ?? 'PENDING',
    filledQty: 0,
    filledCostCents: 0,
    filledFeeCents: 0,
    fillIds: [],
    pendingSlot: input.pendingSlot ?? true,
    createdAtMs: atMs,
    entryBook: book
  };
  state.orders[input.orderId] = order;
}

export function seedSellOrder(
  state: EngineState,
  input: {
    orderId: string;
    ticker: string;
    gameId: string;
    qty: number;
    status?: OrderRecord['status'];
    atMs?: number;
  }
): void {
  const atMs = input.atMs ?? T0;
  const order: OrderRecord = {
    intentId: `SEED-INT-${input.orderId}`,
    orderId: input.orderId,
    side: 'SELL',
    ticker: input.ticker,
    gameId: input.gameId,
    qty: input.qty,
    limitPriceCents: 1,
    reservedCents: 0,
    status: input.status ?? 'PENDING',
    filledQty: 0,
    filledCostCents: 0,
    filledFeeCents: 0,
    fillIds: [],
    pendingSlot: false,
    createdAtMs: atMs
  };
  state.orders[input.orderId] = order;
  const position = state.positions[input.ticker];
  if (position) {
    position.sellOrderId = input.orderId;
    position.exitState = 'SELL_PENDING';
  }
}

export function auditCodes(engine: KairosEngine): string[] {
  return engine.getAudit().map((entry) => entry.code);
}

export function commandsFromAudit(engine: KairosEngine): Array<{ type: string; orderId?: string; reason?: string }> {
  return engine
    .getAudit()
    .filter((entry) => entry.kind === 'COMMAND')
    .map((entry) => ({
      type: String(entry.data?.type ?? entry.code),
      orderId: entry.orderId,
      reason: entry.data?.reason as string | undefined
    }));
}
