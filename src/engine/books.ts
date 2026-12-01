import type { PriceLevel, StoredBook } from './types.js';

/**
 * Normalize a fixture book. We deliberately keep only positive whole-contract
 * levels on the 1c grid. Duplicate price levels are merged so depth math cannot
 * be inflated by repeated levels.
 */
export function normalizeLevels(levels: PriceLevel[] | undefined): PriceLevel[] {
  if (!Array.isArray(levels)) return [];
  const merged = new Map<number, number>();
  for (const level of levels) {
    if (!Array.isArray(level) || level.length < 2) continue;
    const price = Number(level[0]);
    const qty = Number(level[1]);
    if (!Number.isInteger(price) || !Number.isInteger(qty)) continue;
    if (price < 1 || price > 99 || qty <= 0) continue;
    merged.set(price, (merged.get(price) ?? 0) + qty);
  }
  return [...merged.entries()]
    .map(([price, qty]) => [price, qty] as PriceLevel)
    .sort((a, b) => b[0] - a[0]);
}

export function bestYesBid(book: StoredBook): number | undefined {
  return normalizeLevels(book.yesBids)[0]?.[0];
}

/**
 * Exit-side price floor: max(1c, best YES bid - 2c). This is the minimum
 * acceptable sell price for an IOC and the threshold for "qualifying" depth.
 */
export function yesExitFloor(book: StoredBook): number | undefined {
  const best = bestYesBid(book);
  if (best === undefined) return undefined;
  return Math.max(1, best - 2);
}

/** Positive YES depth at or above the exit floor. */
export function qualifyingYesDepth(book: StoredBook, floor?: number): number {
  const threshold = floor ?? yesExitFloor(book);
  if (threshold === undefined) return 0;
  return normalizeLevels(book.yesBids)
    .filter(([price]) => price >= threshold)
    .reduce((sum, [, qty]) => sum + qty, 0);
}

/**
 * Gross proceeds obtainable by walking qualifying YES bids down to the price
 * floor. Any requested quantity that cannot be filled contributes zero, which
 * is what makes B(q) conservative when depth is thin.
 */
export function proceedsForQty(book: StoredBook, qty: number, floor?: number): number {
  if (!Number.isInteger(qty) || qty <= 0) return 0;
  const threshold = floor ?? yesExitFloor(book);
  if (threshold === undefined) return 0;
  let remaining = qty;
  let proceeds = 0;
  for (const [price, levelQty] of normalizeLevels(book.yesBids)) {
    if (price < threshold || remaining <= 0) continue;
    const take = Math.min(remaining, levelQty);
    proceeds += take * price;
    remaining -= take;
    if (remaining === 0) break;
  }
  return proceeds;
}

/** B(q) = gross proceeds / verified owned quantity. Undefined when q <= 0. */
export function bValue(book: StoredBook, qty: number): number | undefined {
  if (!Number.isInteger(qty) || qty <= 0) return undefined;
  return proceedsForQty(book, qty) / qty;
}

/**
 * Test B(q) < B_entry(q) with integer arithmetic, avoiding float equality
 * surprises. Equality must NOT trigger.
 */
export function isBelowStop(book: StoredBook, qty: number, bEntryCents: number): boolean {
  if (qty <= 0) return false;
  if (!Number.isFinite(bEntryCents) || bEntryCents < 0) return false;
  return proceedsForQty(book, qty) < bEntryCents * qty;
}

/**
 * YES buying asks are 100c minus NO bid prices. Best (lowest) ask comes from
 * the highest NO bid. Eligible buying depth is the sum of NO quantity whose
 * implied ask is at or below the 80c cap.
 */
export function bestBuyingAsk(book: StoredBook): number | undefined {
  const bestNoBid = normalizeLevels(book.noBids)[0]?.[0];
  if (bestNoBid === undefined) return undefined;
  return 100 - bestNoBid;
}

export function eligibleBuyingDepth(book: StoredBook, maxAskCents = 80): number {
  return normalizeLevels(book.noBids)
    .filter(([price]) => 100 - price <= maxAskCents)
    .reduce((sum, [, qty]) => sum + qty, 0);
}
