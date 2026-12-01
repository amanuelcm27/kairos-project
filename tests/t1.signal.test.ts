import { describe, expect, it } from 'vitest';
import { KairosEngine } from '../src/engine/engine.js';
import type { SubmitCommand } from '../src/engine/types.js';
import { armAndCross, makeHarness, T0 } from './helpers.js';

function submitCommands(commands: unknown[]): SubmitCommand[] {
  return commands.filter((command): command is SubmitCommand => {
    const candidate = command as { type?: string };
    return candidate.type === 'SUBMIT_BUY' || candidate.type === 'SUBMIT_SELL';
  });
}

describe('T1 - signal lifecycle and consumed skips', () => {
  it('79c -> 80c produces exactly one guarded buy and consumes the arm', async () => {
    const h = makeHarness();
    const { cross } = await armAndCross(h.driver, 'KX-A', T0);

    expect(cross.code).toBe('ENTRY_SUBMITTED');
    const submissions = submitCommands(cross.commands);
    expect(submissions).toHaveLength(1);
    const command = submissions[0]!;
    expect(command.type).toBe('SUBMIT_BUY');
    expect(command.qty).toBe(6);
    expect(command.limitPriceCents).toBe(80);

    const state = h.engine.exportState();
    const order = state.orders[command.orderId]!;
    expect(order.status).toBe('TERMINAL');
    expect(order.filledQty).toBe(6);
    expect(order.reservedCents).toBe(0);
    expect(state.day.filledBuysToday).toBe(1);
    expect(state.cashCents).toBe(50000 - 486);
    expect(state.positions['KX-A']?.qty).toBe(6);
    expect(state.positions['KX-A']?.bEntryCents).toBe(79);

    // A replay of the same crossing cannot submit a second order.
    const replay = await h.engine.handleTrade({
      id: 'TR-KX-A-2',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 2,
      executedAtMs: T0 + 100,
      receivedAtMs: T0 + 100,
      priceCents: 80
    });
    expect(replay.code).toBe('DUPLICATE_TRADE');
    expect(submitCommands(replay.commands)).toHaveLength(0);
  });

  it('already-high startup quotes do not trigger an entry', async () => {
    const h = makeHarness();
    await h.driver.book('KX-A', [[79, 10]], [[20, 10]], T0);
    const at80 = await h.driver.trade('KX-A', 80, T0 + 10);
    expect(submitCommands(at80.commands)).toHaveLength(0);

    const h2 = makeHarness();
    await h2.driver.book('KX-A', [[79, 10]], [[20, 10]], T0);
    const at85 = await h2.driver.trade('KX-A', 85, T0 + 10);
    expect(submitCommands(at85.commands)).toHaveLength(0);
    expect(h2.engine.exportState().positions['KX-A']).toBeUndefined();
  });

  it('duplicate and out-of-order trades cannot trigger or renew an entry', async () => {
    const h = makeHarness();
    await h.driver.book('KX-A', [[79, 10]], [[20, 10]], T0);
    await h.driver.trade('KX-A', 79, T0 + 1);

    const duplicate = await h.engine.handleTrade({
      id: 'TR-KX-A-1',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 1,
      executedAtMs: T0 + 1,
      receivedAtMs: T0 + 1,
      priceCents: 79
    });
    expect(duplicate.code).toBe('DUPLICATE_TRADE');

    h.clock.set(T0 + 2);
    const outOfOrder = await h.engine.handleTrade({
      id: 'TR-KX-A-OLD',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 1,
      executedAtMs: T0 + 2,
      receivedAtMs: T0 + 2,
      priceCents: 79
    });
    expect(outOfOrder.code).toBe('OUT_OF_ORDER_TRADE');

    const cross = await h.driver.trade('KX-A', 80, T0 + 100);
    expect(submitCommands(cross.commands)).toHaveLength(1);
    // The duplicate/out-of-order events did not create extra orders.
    expect(Object.keys(h.engine.exportState().orders)).toHaveLength(1);
  });

  it('rejects stale and future trade timestamps', async () => {
    const h = makeHarness();
    h.clock.set(T0 + 3000);
    const stale = await h.engine.handleTrade({
      id: 'TR-STALE',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 1,
      executedAtMs: T0,
      receivedAtMs: T0 + 3000,
      priceCents: 79
    });
    expect(stale.code).toBe('STALE_TRADE');

    h.clock.set(T0 + 3001);
    const high = await h.engine.handleTrade({
      id: 'TR-STALE-HIGH',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 2,
      executedAtMs: T0 + 3001,
      receivedAtMs: T0 + 3001,
      priceCents: 80
    });
    expect(high.code).toBe('TRADE_ACCEPTED');
    expect(submitCommands(high.commands)).toHaveLength(0);

    const h2 = makeHarness();
    h2.clock.set(T0);
    const future = await h2.engine.handleTrade({
      id: 'TR-FUTURE',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 1,
      executedAtMs: T0 + 1,
      receivedAtMs: T0 + 1,
      priceCents: 79
    });
    expect(future.code).toBe('FUTURE_TIMESTAMP');
  });

  it('accepts a valid crossing exactly at arm expiry and rejects one millisecond later', async () => {
    const exact = makeHarness();
    await exact.driver.book('KX-A', [[79, 10]], [[20, 10]], T0);
    await exact.driver.trade('KX-A', 79, T0 + 1);
    await exact.driver.book('KX-A', [[79, 10]], [[20, 10]], T0 + 59000);
    const atExpiry = await exact.driver.trade('KX-A', 80, T0 + 60001);
    expect(atExpiry.code).toBe('ENTRY_SUBMITTED');
    expect(submitCommands(atExpiry.commands)).toHaveLength(1);

    const expired = makeHarness();
    await expired.driver.book('KX-A', [[79, 10]], [[20, 10]], T0);
    await expired.driver.trade('KX-A', 79, T0 + 1);
    await expired.driver.book('KX-A', [[79, 10]], [[20, 10]], T0 + 59000);
    const afterExpiry = await expired.driver.trade('KX-A', 80, T0 + 60002);
    expect(afterExpiry.code).toBe('SIGNAL_EXPIRED');
    expect(submitCommands(afterExpiry.commands)).toHaveLength(0);
  });

  it('an 81c ask consumes the crossing; a cheaper 80c ask cannot revive it', async () => {
    const h = makeHarness();
    await h.driver.book('KX-A', [[79, 10]], [[19, 10]], T0);
    await h.driver.trade('KX-A', 79, T0 + 1);
    const skipped = await h.driver.trade('KX-A', 80, T0 + 100);
    expect(skipped.code).toBe('ASK_ABOVE_LIMIT');
    expect(submitCommands(skipped.commands)).toHaveLength(0);

    await h.driver.book('KX-A', [[79, 10]], [[20, 10]], T0 + 200);
    const noReviveHigh = await h.driver.trade('KX-A', 81, T0 + 300);
    expect(submitCommands(noReviveHigh.commands)).toHaveLength(0);

    // A low during cooldown is ignored; the required new low must follow it.
    await h.driver.trade('KX-A', 79, T0 + 400);
    const cooldownCross = await h.driver.trade('KX-A', 80, T0 + 500);
    expect(submitCommands(cooldownCross.commands)).toHaveLength(0);

    // cooldownUntil = crossing now (T+100) + 60_000.
    const cooldownUntil = T0 + 60100;
    await h.driver.trade('KX-A', 79, cooldownUntil);
    await h.driver.book('KX-A', [[79, 10]], [[20, 10]], cooldownUntil + 50);
    const qualified = await h.driver.trade('KX-A', 80, cooldownUntil + 100);
    expect(qualified.code).toBe('ENTRY_SUBMITTED');
    expect(submitCommands(qualified.commands)).toHaveLength(1);
  });

  it('a terminal zero fill cannot revive on cheaper quotes; after cooldown a new low+cross can', async () => {
    const h = makeHarness({
      adapterOptions: {
        defaultBehavior: 'auto',
        programs: [{ match: { side: 'BUY', ticker: 'KX-A' }, fills: [], outcome: 'TERMINAL' }]
      }
    });
    await h.driver.book('KX-A', [[79, 10]], [[20, 10]], T0);
    await h.driver.trade('KX-A', 79, T0 + 1);
    const zero = await h.driver.trade('KX-A', 80, T0 + 100);
    expect(zero.code).toBe('ENTRY_SUBMITTED');
    expect(submitCommands(zero.commands)).toHaveLength(1);
    let state = h.engine.exportState();
    expect(state.day.filledBuysToday).toBe(0);
    expect(state.positions['KX-A']).toBeUndefined();
    expect(Object.values(state.orders)[0]?.status).toBe('TERMINAL');

    // Cheaper ask while still in cooldown and no fresh low: no revival.
    await h.driver.book('KX-A', [[79, 10]], [[22, 10]], T0 + 200);
    const cheaper = await h.driver.trade('KX-A', 81, T0 + 300);
    expect(submitCommands(cheaper.commands)).toHaveLength(0);

    const cooldownUntil = T0 + 60100;
    await h.driver.trade('KX-A', 79, cooldownUntil);
    await h.driver.book('KX-A', [[79, 10]], [[20, 10]], cooldownUntil + 50);
    const qualified = await h.driver.trade('KX-A', 80, cooldownUntil + 100);
    expect(qualified.code).toBe('ENTRY_SUBMITTED');
    state = h.engine.exportState();
    expect(state.positions['KX-A']?.qty).toBe(6);
  });
});
