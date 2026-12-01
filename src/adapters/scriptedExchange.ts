import type {
  AdapterContext,
  AdapterFillSpec,
  AdapterResult,
  ExchangeAdapter,
  OrderOutcomeStatus,
  Side
} from '../engine/types.js';
import {
  bestBuyingAsk,
  bestYesBid,
  normalizeLevels,
  yesExitFloor
} from '../engine/books.js';

export interface AdapterProgramMatch {
  side?: Side;
  ticker?: string;
  /** 1-based submission index for this adapter instance. */
  orderIndex?: number;
}

export interface AdapterProgramFill {
  qty: number;
  priceCents: number;
  feeCents?: number;
  executedOffsetMs?: number;
}

export interface AdapterProgram {
  match?: AdapterProgramMatch;
  fills?: AdapterProgramFill[];
  /**
   * Omitted => TERMINAL. `null` => leave the order unresolved (manual
   * reconciliation in a test or replay). "UNKNOWN" => explicit unknown.
   */
  outcome?: OrderOutcomeStatus | null;
  reason?: string;
}

export interface ScriptedAdapterOptions {
  feeCentsPerContract: number;
  programs?: AdapterProgram[];
  /** auto = synthesize fills from the submitted book; none = leave pending. */
  defaultBehavior?: 'auto' | 'none';
}

/**
 * Deterministic local replacement for an exchange. It never touches a
 * network, credentials or a real venue. Two modes:
 *
 * - auto: walks the persisted submission book to synthesize IOC fills.
 * - programs: consumes matching scripted programs in FIFO order, allowing
 *   partial fills, terminal zero fills and explicit UNKNOWN outcomes.
 */
export class ScriptedExchangeAdapter implements ExchangeAdapter {
  private readonly programs: AdapterProgram[];
  private readonly fee: number;
  private readonly defaultBehavior: 'auto' | 'none';
  private submissionIndex = 0;

  constructor(options: ScriptedAdapterOptions) {
    this.fee = options.feeCentsPerContract;
    this.defaultBehavior = options.defaultBehavior ?? 'auto';
    this.programs = [...(options.programs ?? [])];
  }

  push(program: AdapterProgram): void {
    this.programs.push(program);
  }

  submit(context: AdapterContext): AdapterResult {
    const { command, book } = context;
    this.submissionIndex += 1;
    const index = this.programs.findIndex((program) => matches(program.match, command.side, command.ticker, this.submissionIndex));
    if (index >= 0) {
      const [program] = this.programs.splice(index, 1);
      return this.fromProgram(program!, command.atMs, command.orderId);
    }
    if (this.defaultBehavior === 'none') {
      return { fills: [], outcome: null };
    }
    return this.auto(command.side, command.qty, command.orderId, command.atMs, book, context);
  }

  private fromProgram(program: AdapterProgram, atMs: number, orderId: string): AdapterResult {
    const fills: AdapterFillSpec[] = (program.fills ?? []).map((fill, i) => ({
      qty: fill.qty,
      priceCents: fill.priceCents,
      feeCents: fill.feeCents ?? fill.qty * this.fee,
      executedAtMs: atMs + (fill.executedOffsetMs ?? 0),
      fillId: `${orderId}-F${i + 1}`
    }));
    const outcome =
      program.outcome === null
        ? null
        : {
            status: program.outcome ?? 'TERMINAL',
            reason: program.reason,
            atMs
          };
    return { fills, outcome };
  }

  private auto(
    side: Side,
    qty: number,
    orderId: string,
    atMs: number,
    book: AdapterContext['book'],
    context: AdapterContext
  ): AdapterResult {
    if (!book) {
      return { fills: [], outcome: { status: 'TERMINAL', reason: 'NO_BOOK', atMs } };
    }

    if (side === 'BUY') {
      const ask = bestBuyingAsk(book);
      if (ask === undefined || ask > 80) {
        return { fills: [], outcome: { status: 'TERMINAL', reason: 'NO_ELIGIBLE_ASK', atMs } };
      }
      // Walk NO levels. Highest NO bid = lowest YES ask first.
      const levels = normalizeLevels(book.noBids)
        .filter(([price]) => price >= 20)
        .sort((a, b) => b[0] - a[0]);
      const fills = synthesizeFills(
        levels.map(([no, noQty]) => [100 - no, noQty] as const),
        qty,
        orderId,
        atMs,
        this.fee
      );
      return { fills, outcome: { status: 'TERMINAL', atMs } };
    }

    const best = bestYesBid(book);
    if (best === undefined) {
      return { fills: [], outcome: { status: 'TERMINAL', reason: 'NO_BIDS', atMs } };
    }
    const floor = yesExitFloor(book) ?? 1;
    const levels = normalizeLevels(book.yesBids).filter(([price]) => price >= floor);
    const fills = synthesizeFills(levels, qty, orderId, atMs, this.fee);
    void context;
    return { fills, outcome: { status: 'TERMINAL', atMs } };
  }
}

function synthesizeFills(
  levels: ReadonlyArray<readonly [number, number]>,
  requestedQty: number,
  orderId: string,
  atMs: number,
  feePerContract: number
): AdapterFillSpec[] {
  let remaining = requestedQty;
  const fills: AdapterFillSpec[] = [];
  for (const [price, levelQty] of levels) {
    if (remaining <= 0) break;
    const qty = Math.min(remaining, levelQty);
    if (qty <= 0) continue;
    fills.push({
      qty,
      priceCents: price,
      feeCents: qty * feePerContract,
      executedAtMs: atMs,
      fillId: `${orderId}-F${fills.length + 1}`
    });
    remaining -= qty;
  }
  return fills;
}

function matches(
  match: AdapterProgramMatch | undefined,
  side: Side,
  ticker: string,
  orderIndex: number
): boolean {
  if (!match) return true;
  if (match.side && match.side !== side) return false;
  if (match.ticker && match.ticker !== ticker) return false;
  if (match.orderIndex && match.orderIndex !== orderIndex) return false;
  return true;
}
