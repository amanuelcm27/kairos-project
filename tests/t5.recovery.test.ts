import { describe, expect, it } from 'vitest';
import { KairosEngine } from '../src/engine/engine.js';
import { ScriptedExchangeAdapter } from '../src/adapters/scriptedExchange.js';
import type { BookEvent, SubmitCommand, TradeEvent } from '../src/engine/types.js';
import { armAndCross, makeHarness, ManualClock, T0 } from './helpers.js';

function sellCommands(commands: unknown[]): SubmitCommand[] {
  return commands.filter((command): command is SubmitCommand => {
    return (command as { type?: string }).type === 'SUBMIT_SELL';
  });
}

describe('T5 - unknown outcomes and restart', () => {
  it('rejects a malformed saved state instead of silently loading it', () => {
    const h = makeHarness();
    const saved = JSON.parse(h.engine.save()) as Record<string, unknown>;
    saved.cashCents = -1;
    const clock = new ManualClock(T0);
    const adapter = new ScriptedExchangeAdapter({ feeCentsPerContract: 1, defaultBehavior: 'none' });
    expect(() => KairosEngine.fromSerialized(JSON.stringify(saved), { clock, adapter })).toThrow(
      /cashCents cannot be negative/
    );
  });

  it('retains obligations across save/load, requires RESUME, blocks re-entry and reconciles fills once', async () => {
    const h = makeHarness({ adapterOptions: { defaultBehavior: 'none' } });
    const first = await armAndCross(h.driver, 'KX-A', T0);
    const buyCommand = first.cross.commands.find(
      (command): command is SubmitCommand => (command as { type?: string }).type === 'SUBMIT_BUY'
    )!;
    await h.driver.outcome(buyCommand.orderId, 'UNKNOWN', T0 + 200);
    const saved = h.engine.save();

    let state = h.engine.exportState();
    expect(state.orders[buyCommand.orderId]?.status).toBe('UNKNOWN');
    expect(state.orders[buyCommand.orderId]?.reservedCents).toBe(486);
    expect(state.cashCents).toBe(50000);

    const clock = new ManualClock(T0 + 200);
    const adapter = new ScriptedExchangeAdapter({ feeCentsPerContract: 1, defaultBehavior: 'none' });
    const loaded = KairosEngine.fromSerialized(saved, { clock, adapter });
    state = loaded.exportState();
    expect(state.recoveryRequired).toBe(true);
    expect(state.orders[buyCommand.orderId]?.reservedCents).toBe(486);
    expect(state.orders[buyCommand.orderId]?.status).toBe('UNKNOWN');

    // Before RESUME, a different contract cannot start a new entry.
    clock.set(T0 + 300);
    await loaded.handleBook({
      id: 'BK-B-1',
      ticker: 'KX-B',
      seq: 1,
      executedAtMs: T0 + 300,
      receivedAtMs: T0 + 300,
      yesBids: [[79, 10]],
      noBids: [[20, 10]]
    });
    const bLow = await loaded.handleTrade({
      id: 'TR-B-1',
      ticker: 'KX-B',
      gameId: 'GAME-B',
      seq: 1,
      executedAtMs: T0 + 300,
      receivedAtMs: T0 + 300,
      priceCents: 79
    });
    expect(bLow.code).toBe('TRADE_ACCEPTED');
    clock.set(T0 + 400);
    const bCross = await loaded.handleTrade({
      id: 'TR-B-2',
      ticker: 'KX-B',
      gameId: 'GAME-B',
      seq: 2,
      executedAtMs: T0 + 400,
      receivedAtMs: T0 + 400,
      priceCents: 80
    });
    expect(bCross.code).toBe('RECOVERY_RESUME_REQUIRED');

    const resumed = await loaded.handleOperator({ action: 'RESUME', receivedAtMs: T0 + 500 });
    expect(resumed.code).toBe('RECOVERY_RESUMED');
    expect(loaded.exportState().recoveryRequired).toBe(false);

    // Same contract remains blocked by the unresolved intent.
    clock.set(T0 + 900);
    await loaded.handleBook({
      id: 'BK-A-2',
      ticker: 'KX-A',
      seq: 2,
      executedAtMs: T0 + 900,
      receivedAtMs: T0 + 900,
      yesBids: [[79, 10]],
      noBids: [[20, 10]]
    });
    clock.set(T0 + 1000);
    await loaded.handleTrade({
      id: 'TR-A-3',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 3,
      executedAtMs: T0 + 1000,
      receivedAtMs: T0 + 1000,
      priceCents: 79
    });
    clock.set(T0 + 1100);
    const aCross = await loaded.handleTrade({
      id: 'TR-A-4',
      ticker: 'KX-A',
      gameId: 'GAME-A',
      seq: 4,
      executedAtMs: T0 + 1100,
      receivedAtMs: T0 + 1100,
      priceCents: 80
    });
    expect(aCross.code).toBe('ACTIVE_INTENT');

    // A fresh contract can enter after the explicit resume.
    clock.set(T0 + 1900);
    await loaded.handleBook({
      id: 'BK-C-1',
      ticker: 'KX-C',
      seq: 1,
      executedAtMs: T0 + 1900,
      receivedAtMs: T0 + 1900,
      yesBids: [[79, 10]],
      noBids: [[20, 10]]
    });
    const cLow: TradeEvent = {
      id: 'TR-C-1',
      ticker: 'KX-C',
      gameId: 'GAME-C',
      seq: 1,
      executedAtMs: T0 + 2000,
      receivedAtMs: T0 + 2000,
      priceCents: 79
    };
    clock.set(T0 + 2000);
    await loaded.handleTrade(cLow);
    clock.set(T0 + 2100);
    const cCross = await loaded.handleTrade({
      id: 'TR-C-2',
      ticker: 'KX-C',
      gameId: 'GAME-C',
      seq: 2,
      executedAtMs: T0 + 2100,
      receivedAtMs: T0 + 2100,
      priceCents: 80
    });
    expect(cCross.code).toBe('ENTRY_SUBMITTED');

    // Reconcile a partial fill on the unresolved original order, then a
    // terminal remainder. The same fill replayed must not alter state again.
    clock.set(T0 + 3000);
    const reconFill = {
      fillId: 'RECON-A-1',
      orderId: buyCommand.orderId,
      side: 'BUY' as const,
      qty: 2,
      priceCents: 80,
      feeCents: 2,
      executedAtMs: T0 + 3000,
      receivedAtMs: T0 + 3000
    };
    const partial = await loaded.handleFill(reconFill);
    expect(partial.code).toBe('BUY_FILL_APPLIED');
    state = loaded.exportState();
    expect(state.cashCents).toBe(50000 - 162);
    expect(state.orders[buyCommand.orderId]?.reservedCents).toBe(324);
    expect(state.positions['KX-A']?.qty).toBe(2);
    expect(state.day.filledBuysToday).toBe(1);

    clock.set(T0 + 3100);
    await loaded.handleOrderOutcome({
      orderId: buyCommand.orderId,
      status: 'TERMINAL',
      receivedAtMs: T0 + 3100
    });
    state = loaded.exportState();
    expect(state.orders[buyCommand.orderId]?.reservedCents).toBe(0);
    expect(state.orders[buyCommand.orderId]?.status).toBe('TERMINAL');
    expect(state.positions['KX-A']?.qty).toBe(2);
    expect(state.day.filledBuysToday).toBe(1);

    const replay = await loaded.handleFill(reconFill);
    expect(replay.code).toBe('DUPLICATE_FILL');
    state = loaded.exportState();
    expect(state.cashCents).toBe(50000 - 162);
    expect(state.positions['KX-A']?.qty).toBe(2);
    expect(state.day.filledBuysToday).toBe(1);
    expect(state.orders[buyCommand.orderId]?.reservedCents).toBe(0);
  });

  it('an UNKNOWN exit blocks duplicate sells until reconciliation, then retries from the fresh bid', async () => {
    const h = makeHarness({
      adapterOptions: {
        defaultBehavior: 'none',
        programs: [
          {
            match: { side: 'BUY', ticker: 'KX-A' },
            fills: [{ qty: 6, priceCents: 80, feeCents: 6 }],
            outcome: 'TERMINAL'
          }
        ]
      }
    });
    await armAndCross(h.driver, 'KX-A', T0);
    const sellResult = await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 1000);
    const sellCommand = sellCommands(sellResult.commands)[0]!;
    await h.driver.outcome(sellCommand.orderId, 'UNKNOWN', T0 + 1100);
    const saved = h.engine.save();

    const clock = new ManualClock(T0 + 1100);
    const adapter = new ScriptedExchangeAdapter({ feeCentsPerContract: 1, defaultBehavior: 'none' });
    const loaded = KairosEngine.fromSerialized(saved, { clock, adapter });
    let state = loaded.exportState();
    expect(state.positions['KX-A']?.exitState).toBe('SELL_UNKNOWN');
    expect(state.orders[sellCommand.orderId]?.status).toBe('UNKNOWN');

    // A fresh stop-level book cannot submit another sell while UNKNOWN.
    clock.set(T0 + 1200);
    const blockedBook: BookEvent = {
      id: 'BK-A-3',
      ticker: 'KX-A',
      seq: 3,
      executedAtMs: T0 + 1200,
      receivedAtMs: T0 + 1200,
      yesBids: [[78, 10]],
      noBids: [[20, 10]]
    };
    const blocked = await loaded.handleBook(blockedBook);
    expect(sellCommands(blocked.commands)).toHaveLength(0);
    expect(loaded.exportState().positions['KX-A']?.qty).toBe(6);

    // Reconcile partial sale + terminal remainder.
    clock.set(T0 + 1300);
    await loaded.handleFill({
      fillId: 'RECON-SELL-1',
      orderId: sellCommand.orderId,
      side: 'SELL',
      qty: 2,
      priceCents: 76,
      feeCents: 2,
      executedAtMs: T0 + 1300,
      receivedAtMs: T0 + 1300
    });
    clock.set(T0 + 1400);
    await loaded.handleOrderOutcome({
      orderId: sellCommand.orderId,
      status: 'TERMINAL',
      receivedAtMs: T0 + 1400
    });
    state = loaded.exportState();
    expect(state.positions['KX-A']?.qty).toBe(4);
    expect(state.positions['KX-A']?.stopLatched).toBe(true);
    expect(state.positions['KX-A']?.sellRetryAtMs).toBe(T0 + 3400);
    expect(state.orders[sellCommand.orderId]?.status).toBe('TERMINAL');

    // At the retry boundary, price the next IOC from the fresh 77c bid.
    clock.set(T0 + 3400);
    const retry = await loaded.handleBook({
      id: 'BK-A-4',
      ticker: 'KX-A',
      seq: 4,
      executedAtMs: T0 + 3400,
      receivedAtMs: T0 + 3400,
      yesBids: [[77, 10]],
      noBids: [[20, 10]]
    });
    const retrySell = sellCommands(retry.commands)[0]!;
    expect(retrySell.qty).toBe(4);
    expect(retrySell.limitPriceCents).toBe(75);
  });
});
