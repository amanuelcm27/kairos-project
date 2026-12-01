import { describe, expect, it } from 'vitest';
import { maxBuyLimitForDay } from '../src/engine/config.js';
import { armAndCross, makeHarness, T0 } from './helpers.js';
import type { SubmitCommand } from '../src/engine/types.js';

function buys(commands: unknown[]): SubmitCommand[] {
  return commands.filter((command): command is SubmitCommand => {
    return (command as { type?: string }).type === 'SUBMIT_BUY';
  });
}

describe('T2 - fee-inclusive sizing and selling depth', () => {
  it('sizes 6 contracts, reserves 486c, debits 486c at the 80c cap plus 1c fee', async () => {
    const h = makeHarness({ adapterOptions: { defaultBehavior: 'none' } });
    const { cross } = await armAndCross(h.driver, 'KX-A', T0);
    expect(cross.code).toBe('ENTRY_SUBMITTED');
    const command = buys(cross.commands)[0]!;
    expect(command.qty).toBe(6);
    expect(command.limitPriceCents).toBe(80);

    let state = h.engine.exportState();
    const order = state.orders[command.orderId]!;
    expect(order.reservedCents).toBe(486);
    expect(state.cashCents).toBe(50000);
    expect(order.entryBook?.yesBids).toEqual([[79, 10]]);
    expect(order.entryBook?.noBids).toEqual([[20, 10]]);
    expect(order.bEntryCents).toBeUndefined();

    await h.driver.fill(command.orderId, 'BUY', 6, 80, 6, T0 + 300);
    await h.driver.outcome(command.orderId, 'TERMINAL', T0 + 301);
    state = h.engine.exportState();
    expect(state.cashCents).toBe(50000 - 486);
    expect(state.day.grossBuySpendTodayCents).toBe(486);
    expect(state.day.filledBuysToday).toBe(1);
    expect(state.orders[command.orderId]?.reservedCents).toBe(0);
    expect(state.positions['KX-A']?.qty).toBe(6);
    expect(state.positions['KX-A']?.costBasisCents).toBe(486);
    expect(state.positions['KX-A']?.bEntryCents).toBe(79);
    expect(state.positions['KX-A']?.entryBook.yesBids).toEqual([[79, 10]]);
  });

  it('skips when qualifying YES depth is absent rather than resizing', async () => {
    const h = makeHarness();
    const { cross } = await armAndCross(h.driver, 'KX-A', T0, {
      yesBids: [],
      noBids: [[20, 10]]
    });
    expect(cross.code).toBe('INSUFFICIENT_EXIT_DEPTH');
    expect(cross.commands).toHaveLength(0);
    const state = h.engine.exportState();
    expect(Object.keys(state.orders)).toHaveLength(0);
    expect(state.positions['KX-A']).toBeUndefined();
  });

  it('skips when qualifying YES depth cannot cover the full planned quantity', async () => {
    const h = makeHarness();
    const { cross } = await armAndCross(h.driver, 'KX-A', T0, {
      yesBids: [[79, 3]],
      noBids: [[20, 10]]
    });
    expect(cross.code).toBe('INSUFFICIENT_EXIT_DEPTH');
    expect(cross.commands).toHaveLength(0);
    expect(Object.keys(h.engine.exportState().orders)).toHaveLength(0);
  });

  it('deposits, sales and fee reconciliation never increase frozen D or the per-buy allocation', async () => {
    const deposit = makeHarness();
    const dBefore = deposit.engine.exportState().baselines.D_cents;
    const alloc = await deposit.engine.applyExternalAllocation(10000, T0);
    expect(alloc.code).toBe('EXTERNAL_ALLOCATION');
    const depositedState = deposit.engine.exportState();
    expect(depositedState.cashCents).toBe(60000);
    expect(depositedState.baselines.D_cents).toBe(dBefore);
    expect(maxBuyLimitForDay(depositedState.baselines.D_cents)).toBe(500);

    const { cross } = await armAndCross(deposit.driver, 'KX-A', T0 + 10);
    const command = buys(cross.commands)[0]!;
    expect(command.qty).toBe(6); // cash is larger but the 1%-of-D budget still bounds qty

    const sale = makeHarness();
    await armAndCross(sale.driver, 'KX-A', T0);
    const dBeforeSale = sale.engine.exportState().baselines.D_cents;
    const sellResult = await sale.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 1000);
    const sellCommands = sellResult.commands.filter(
      (item) => (item as { type?: string }).type === 'SUBMIT_SELL'
    );
    expect(sellCommands).toHaveLength(1);
    const postSale = sale.engine.exportState();
    // The IOC limit is 76c (fresh best bid 78c minus the 2c cushion), but the
    // auto adapter fills at the available 78c bid, which is better than limit.
    expect(postSale.cashCents).toBe(49514 + (6 * 78 - 6));
    expect(postSale.baselines.D_cents).toBe(dBeforeSale);
    expect(maxBuyLimitForDay(postSale.baselines.D_cents)).toBe(500);
    expect(postSale.day.grossBuySpendTodayCents).toBe(486);

    const fee = makeHarness({
      adapterOptions: {
        defaultBehavior: 'auto',
        programs: [
          {
            match: { side: 'BUY', ticker: 'KX-A' },
            fills: [{ qty: 6, priceCents: 79, feeCents: 6 }],
            outcome: 'TERMINAL'
          }
        ]
      }
    });
    await armAndCross(fee.driver, 'KX-A', T0);
    const postFee = fee.engine.exportState();
    expect(postFee.cashCents).toBe(50000 - (6 * 79 + 6));
    expect(postFee.baselines.D_cents).toBe(50000);
    expect(maxBuyLimitForDay(postFee.baselines.D_cents)).toBe(500);
  });
});
