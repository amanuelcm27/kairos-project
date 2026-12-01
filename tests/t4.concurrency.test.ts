import { describe, expect, it } from 'vitest';
import type { SubmitCommand } from '../src/engine/types.js';
import { armAndCross, makeHarness, seedBuyOrder, seedPosition, T0 } from './helpers.js';

function buys(commands: unknown[]): SubmitCommand[] {
  return commands.filter((command): command is SubmitCommand => {
    return (command as { type?: string }).type === 'SUBMIT_BUY';
  });
}

describe('T4 - quota, exposure and concurrent requests', () => {
  it('seeds 99 buys and admits at most one of two concurrent crossings; first partial fill is the 100th count', async () => {
    const h = makeHarness({
      seed: (state) => {
        state.day.filledBuysToday = 99;
      },
      adapterOptions: { defaultBehavior: 'none' }
    });
    await h.driver.book('KX-A', [[79, 10]], [[20, 10]], T0);
    await h.driver.book('KX-B', [[79, 10]], [[20, 10]], T0);
    await h.driver.trade('KX-A', 79, T0 + 1);
    await h.driver.trade('KX-B', 79, T0 + 1);

    const [a, b] = await Promise.all([
      h.driver.trade('KX-A', 80, T0 + 100),
      h.driver.trade('KX-B', 80, T0 + 100)
    ]);
    const admitted = [a, b].filter((result) => result.code === 'ENTRY_SUBMITTED');
    const blocked = [a, b].filter((result) => result.code === 'QUOTA_100');
    expect(admitted).toHaveLength(1);
    expect(blocked).toHaveLength(1);
    expect(buys(a.commands).length + buys(b.commands).length).toBe(1);

    const command = buys(admitted[0]!.commands)[0]!;
    let state = h.engine.exportState();
    expect(state.day.filledBuysToday).toBe(99);
    expect(state.orders[command.orderId]?.reservedCents).toBe(486);

    await h.driver.fill(command.orderId, 'BUY', 2, 80, 2, T0 + 200);
    state = h.engine.exportState();
    expect(state.day.filledBuysToday).toBe(100);
    expect(state.orders[command.orderId]?.pendingSlot).toBe(false);
    expect(state.orders[command.orderId]?.reservedCents).toBe(324);
    expect(state.positions[command.ticker]?.qty).toBe(2);

    await h.driver.fill(command.orderId, 'BUY', 4, 80, 4, T0 + 300);
    state = h.engine.exportState();
    expect(state.day.filledBuysToday).toBe(100); // later fills do not add counts
    expect(state.orders[command.orderId]?.reservedCents).toBe(0);
    expect(state.positions[command.ticker]?.qty).toBe(6);
    expect(state.cashCents).toBe(49514);

    await h.driver.outcome(command.orderId, 'TERMINAL', T0 + 301);
    state = h.engine.exportState();
    expect(state.day.filledBuysToday).toBe(100);
    expect(state.orders[command.orderId]?.status).toBe('TERMINAL');
  });

  it('a confirmed whole-order zero fill releases the unused slot', async () => {
    const h = makeHarness({
      seed: (state) => {
        state.day.filledBuysToday = 99;
      },
      adapterOptions: { defaultBehavior: 'none' }
    });
    const first = await armAndCross(h.driver, 'KX-A', T0);
    const command = buys(first.cross.commands)[0]!;
    await h.driver.outcome(command.orderId, 'TERMINAL', T0 + 500);
    let state = h.engine.exportState();
    expect(state.day.filledBuysToday).toBe(99);
    expect(state.orders[command.orderId]?.reservedCents).toBe(0);
    expect(state.orders[command.orderId]?.pendingSlot).toBe(false);

    const second = await armAndCross(h.driver, 'KX-B', T0 + 1000);
    expect(second.cross.code).toBe('ENTRY_SUBMITTED');
    expect(buys(second.cross.commands)).toHaveLength(1);
    state = h.engine.exportState();
    expect(state.day.filledBuysToday).toBe(99);
  });

  it('at 100 filled buys a protective exit still works', async () => {
    const h = makeHarness({
      seed: (state) => {
        state.day.filledBuysToday = 100;
        seedPosition(state, {
          ticker: 'KX-A',
          gameId: 'GAME-A',
          qty: 6,
          stopLatched: true,
          exitState: 'LATCHED'
        });
      }
    });
    const result = await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 1000);
    const sell = result.commands.find(
      (command): command is SubmitCommand =>
        (command as { type?: string }).type === 'SUBMIT_SELL'
    );
    expect(sell).toBeDefined();
    expect(sell?.qty).toBe(6);
    expect(h.engine.exportState().positions['KX-A']).toBeUndefined();
  });

  it('enforces the total exposure cap at equality and one cent above, including pending reservations', async () => {
    const makeTotalHarness = (reservedCents: number) =>
      makeHarness({
        config: {
          dailyGrossSpendCapCents: 100000,
          perGameExposureCapCents: 100000
        },
        seed: (state) => {
          seedBuyOrder(state, {
            orderId: 'SEED-TOTAL',
            ticker: 'KX-A',
            gameId: 'GAME-A',
            qty: 6,
            reservedCents,
            status: 'UNKNOWN'
          });
        },
        adapterOptions: { defaultBehavior: 'none' }
      });

    const equality = makeTotalHarness(9919);
    const atCap = await armAndCross(equality.driver, 'KX-B', T0);
    expect(atCap.cross.code).toBe('ENTRY_SUBMITTED');
    const command = buys(atCap.cross.commands)[0]!;
    expect(command.qty).toBe(1);
    expect(equality.engine.exportState().orders[command.orderId]?.reservedCents).toBe(81);

    const above = makeTotalHarness(9920);
    const overCap = await armAndCross(above.driver, 'KX-B', T0);
    expect(overCap.cross.code).toBe('TOTAL_EXPOSURE_CAP');
    expect(buys(overCap.cross.commands)).toHaveLength(0);
    expect(Object.keys(above.engine.exportState().positions)).toHaveLength(0);
  });

  it('enforces the per-game cap across two tickers at equality and one cent above', async () => {
    const makeGameHarness = (reservedCents: number) =>
      makeHarness({
        config: {
          dailyGrossSpendCapCents: 100000,
          totalExposureCapCents: 100000
        },
        seed: (state) => {
          seedBuyOrder(state, {
            orderId: 'SEED-GAME',
            ticker: 'KX-A',
            gameId: 'GAME-A',
            qty: 6,
            reservedCents,
            status: 'UNKNOWN'
          });
        },
        adapterOptions: { defaultBehavior: 'none' }
      });

    const equality = makeGameHarness(919);
    const atCap = await armAndCross(equality.driver, 'KX-A2', T0);
    expect(atCap.cross.code).toBe('ENTRY_SUBMITTED');
    const command = buys(atCap.cross.commands)[0]!;
    expect(command.qty).toBe(1);
    let state = equality.engine.exportState();
    const pendingReservations = Object.values(state.orders)
      .filter((order) => order.status !== 'TERMINAL')
      .reduce((sum, order) => sum + order.reservedCents, 0);
    expect(pendingReservations).toBe(1000);

    const above = makeGameHarness(920);
    const overCap = await armAndCross(above.driver, 'KX-A2', T0);
    expect(overCap.cross.code).toBe('GAME_EXPOSURE_CAP');
    expect(buys(overCap.cross.commands)).toHaveLength(0);
  });
});
