import { describe, expect, it } from 'vitest';
import { ScriptedExchangeAdapter } from '../src/adapters/scriptedExchange.js';
import { KairosEngine } from '../src/engine/engine.js';
import type { SubmitCommand } from '../src/engine/types.js';
import { armAndCross, auditCodes, makeHarness, ManualClock, T0 } from './helpers.js';

function sells(commands: unknown[]): SubmitCommand[] {
  return commands.filter((command): command is SubmitCommand => {
    return (command as { type?: string }).type === 'SUBMIT_SELL';
  });
}

const partialThenRetryPrograms = [
  {
    match: { side: 'SELL' as const, ticker: 'KX-A' },
    fills: [{ qty: 2, priceCents: 76, feeCents: 2 }],
    outcome: 'TERMINAL' as const
  },
  {
    match: { side: 'SELL' as const, ticker: 'KX-A' },
    fills: [{ qty: 4, priceCents: 82, feeCents: 4 }],
    outcome: 'TERMINAL' as const
  }
];

describe('T3 - fixed, latched exits', () => {
  it('equality does not exit; 78c triggers, partial sale stays latched through an 85c rebound, retry uses fresh bid', async () => {
    const h = makeHarness({
      adapterOptions: { defaultBehavior: 'auto', programs: [...partialThenRetryPrograms] }
    });
    await armAndCross(h.driver, 'KX-A', T0);
    let state = h.engine.exportState();
    expect(state.positions['KX-A']?.qty).toBe(6);
    expect(state.positions['KX-A']?.bEntryCents).toBe(79);

    const equality = await h.driver.book('KX-A', [[79, 10]], [[20, 10]], T0 + 1000);
    expect(sells(equality.commands)).toHaveLength(0);
    state = h.engine.exportState();
    expect(state.positions['KX-A']?.stopLatched).toBe(false);
    expect(state.positions['KX-A']?.exitState).toBe('NONE');

    const below = await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 2000);
    const firstSell = sells(below.commands)[0]!;
    expect(firstSell.qty).toBe(6);
    expect(firstSell.limitPriceCents).toBe(76);
    state = h.engine.exportState();
    expect(state.positions['KX-A']?.qty).toBe(4);
    expect(state.positions['KX-A']?.stopLatched).toBe(true);
    expect(state.positions['KX-A']?.exitState).toBe('LATCHED');
    expect(state.positions['KX-A']?.sellRetryAtMs).toBe(T0 + 4000);
    expect(state.cashCents).toBe(49514 + (2 * 76 - 2));

    const rebound = await h.driver.book('KX-A', [[85, 10]], [[20, 10]], T0 + 3000);
    expect(sells(rebound.commands)).toHaveLength(0);
    state = h.engine.exportState();
    expect(state.positions['KX-A']?.qty).toBe(4);
    expect(state.positions['KX-A']?.stopLatched).toBe(true);

    const retry = await h.driver.book('KX-A', [[84, 10]], [[20, 10]], T0 + 4000);
    const secondSell = sells(retry.commands)[0]!;
    expect(secondSell.qty).toBe(4);
    expect(secondSell.limitPriceCents).toBe(82); // fresh 84c bid - 2c, never entry 79c - 2c
    state = h.engine.exportState();
    expect(state.positions['KX-A']).toBeUndefined();
    expect(state.cashCents).toBe(49514 + (2 * 76 - 2) + (4 * 82 - 4));
  });

  it('a 75c best bid prices the sell from the fresh bid and a no-bid book blocks rather than sells', async () => {
    const lowBid = makeHarness();
    await armAndCross(lowBid.driver, 'KX-A', T0);
    const result = await lowBid.driver.book('KX-A', [[75, 10]], [[20, 10]], T0 + 1000);
    const sell = sells(result.commands)[0]!;
    expect(sell.limitPriceCents).toBe(73);
    expect(lowBid.engine.exportState().positions['KX-A']).toBeUndefined();

    const noBid = makeHarness();
    await armAndCross(noBid.driver, 'KX-A', T0);
    const blocked = await noBid.driver.book('KX-A', [], [[20, 10]], T0 + 1000);
    expect(sells(blocked.commands)).toHaveLength(0);
    const state = noBid.engine.exportState();
    expect(state.positions['KX-A']?.qty).toBe(6);
    expect(state.positions['KX-A']?.stopLatched).toBe(true);
    expect(state.positions['KX-A']?.exitState).toBe('LATCHED');
    expect(auditCodes(noBid.engine)).toContain('EXIT_BLOCKED_NO_BIDS');
  });

  it('a stale book is not treated as a zero mark and cannot trigger or sell', async () => {
    const h = makeHarness();
    await armAndCross(h.driver, 'KX-A', T0);
    const stale = await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0, {
      receivedAtMs: T0 + 2500
    });
    expect(stale.code).toBe('STALE_BOOK');
    expect(sells(stale.commands)).toHaveLength(0);
    const state = h.engine.exportState();
    expect(state.positions['KX-A']?.stopLatched).toBe(false);
    expect(state.positions['KX-A']?.exitState).toBe('NONE');
  });

  it('rejects an oversell fill and never lets owned quantity go negative', async () => {
    const h = makeHarness({
      adapterOptions: {
        defaultBehavior: 'auto',
        programs: [
          {
            match: { side: 'SELL', ticker: 'KX-A' },
            fills: [{ qty: 7, priceCents: 76, feeCents: 7 }],
            outcome: 'TERMINAL'
          }
        ]
      }
    });
    await armAndCross(h.driver, 'KX-A', T0);
    const result = await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 1000);
    expect(sells(result.commands)).toHaveLength(1);
    const state = h.engine.exportState();
    expect(state.positions['KX-A']?.qty).toBe(6);
    expect(state.cashCents).toBe(49514);
    expect(auditCodes(h.engine)).toContain('OVERSELL_REJECTED');
  });

  it('keeps the original B_entry reference across save/load', async () => {
    const h = makeHarness();
    await armAndCross(h.driver, 'KX-A', T0);
    const saved = h.engine.save();

    const clock = new ManualClock(T0 + 1000);
    const adapter = new ScriptedExchangeAdapter({
      feeCentsPerContract: 1,
      defaultBehavior: 'auto'
    });
    const loaded = KairosEngine.fromSerialized(saved, { clock, adapter });
    let state = loaded.exportState();
    expect(state.positions['KX-A']?.bEntryCents).toBe(79);

    // Equality after load does not trigger; the original 79c reference is
    // retained instead of being replaced by purchase price or a rebound.
    clock.set(T0 + 1000);
    const equality = await loaded.handleBook({
      id: 'BK-LOAD-1',
      ticker: 'KX-A',
      seq: 2,
      executedAtMs: T0 + 1000,
      receivedAtMs: T0 + 1000,
      yesBids: [[79, 10]],
      noBids: [[20, 10]]
    });
    expect(equality.commands).toHaveLength(0);
    state = loaded.exportState();
    expect(state.positions['KX-A']?.stopLatched).toBe(false);

    clock.set(T0 + 1500);
    const below = await loaded.handleBook({
      id: 'BK-LOAD-2',
      ticker: 'KX-A',
      seq: 3,
      executedAtMs: T0 + 1500,
      receivedAtMs: T0 + 1500,
      yesBids: [[78, 10]],
      noBids: [[20, 10]]
    });
    const sell = below.commands.find((command) => (command as { type?: string }).type === 'SUBMIT_SELL') as
      | SubmitCommand
      | undefined;
    expect(sell?.limitPriceCents).toBe(76);
    expect(loaded.exportState().positions['KX-A']).toBeUndefined();
  });

  it('latches through save/load and rebonds, then retries from the fresh bid after two seconds', async () => {
    const h = makeHarness({
      adapterOptions: {
        defaultBehavior: 'auto',
        programs: [{ match: { side: 'SELL', ticker: 'KX-A' }, fills: [{ qty: 2, priceCents: 76, feeCents: 2 }], outcome: 'TERMINAL' }]
      }
    });
    await armAndCross(h.driver, 'KX-A', T0);
    await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 1000);
    const saved = h.engine.save();

    const clock = new ManualClock(T0 + 1000);
    const adapter = new ScriptedExchangeAdapter({ feeCentsPerContract: 1, defaultBehavior: 'auto' });
    const loaded = KairosEngine.fromSerialized(saved, { clock, adapter });
    let state = loaded.exportState();
    expect(state.positions['KX-A']?.qty).toBe(4);
    expect(state.positions['KX-A']?.stopLatched).toBe(true);
    expect(state.positions['KX-A']?.exitState).toBe('LATCHED');

    clock.set(T0 + 2500);
    const rebound = await loaded.handleBook({
      id: 'BK-LOAD-3',
      ticker: 'KX-A',
      seq: 3,
      executedAtMs: T0 + 2500,
      receivedAtMs: T0 + 2500,
      yesBids: [[85, 10]],
      noBids: [[20, 10]]
    });
    expect(rebound.commands).toHaveLength(0);
    expect(loaded.exportState().positions['KX-A']?.qty).toBe(4);

    clock.set(T0 + 3000);
    const retry = await loaded.handleBook({
      id: 'BK-LOAD-4',
      ticker: 'KX-A',
      seq: 4,
      executedAtMs: T0 + 3000,
      receivedAtMs: T0 + 3000,
      yesBids: [[84, 10]],
      noBids: [[20, 10]]
    });
    const sell = retry.commands.find((command) => (command as { type?: string }).type === 'SUBMIT_SELL') as
      | SubmitCommand
      | undefined;
    expect(sell?.limitPriceCents).toBe(82);
    state = loaded.exportState();
    expect(state.positions['KX-A']).toBeUndefined();
  });
});
