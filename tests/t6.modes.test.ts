import { describe, expect, it } from 'vitest';
import { KairosEngine } from '../src/engine/engine.js';
import { ScriptedExchangeAdapter } from '../src/adapters/scriptedExchange.js';
import type { Mode, SubmitCommand } from '../src/engine/types.js';
import {
  armAndCross,
  commandsFromAudit,
  makeHarness,
  ManualClock,
  seedBuyOrder,
  seedPosition,
  seedSellOrder,
  T0
} from './helpers.js';

function submits(commands: unknown[]): SubmitCommand[] {
  return commands.filter((command): command is SubmitCommand => {
    const type = (command as { type?: string }).type;
    return type === 'SUBMIT_BUY' || type === 'SUBMIT_SELL';
  });
}

const ALL_MODES: Mode[] = ['LIVE', 'EXIT_ONLY', 'OFF', 'DEMO', 'STOPPING'];

function modeHarness(mode: Mode) {
  return makeHarness({
    mode,
    seed: (state) => {
      seedBuyOrder(state, {
        orderId: `SEED-BUY-${mode}`,
        ticker: 'KX-A',
        gameId: 'GAME-A',
        qty: 6,
        reservedCents: 486,
        status: 'PENDING'
      });
    },
    adapterOptions: { defaultBehavior: 'none' }
  });
}

describe('T6 - modes and loss halt', () => {
  it('PAUSE is mode-safe and idempotent across all five modes', async () => {
    for (const mode of ALL_MODES) {
      const h = modeHarness(mode);
      const first = await h.driver.operator('PAUSE', T0 + 100);
      const stateAfterFirst = h.engine.exportState();

      if (mode === 'LIVE') {
        expect(first.code).toBe('MODE_EXIT_ONLY');
        expect(stateAfterFirst.mode).toBe('EXIT_ONLY');
        expect(commandsFromAudit(h.engine).map((command) => command.type)).toEqual(['CANCEL_ORDER']);
      } else if (mode === 'EXIT_ONLY') {
        expect(first.code).toBe('MODE_EXIT_ONLY_IDEMPOTENT');
        expect(stateAfterFirst.mode).toBe('EXIT_ONLY');
        expect(first.commands).toHaveLength(0);
      } else {
        expect(stateAfterFirst.mode).toBe(mode);
        expect(first.commands).toHaveLength(0);
      }

      const second = await h.driver.operator('PAUSE', T0 + 200);
      expect(second.commands).toHaveLength(0);
      expect(h.engine.exportState().mode).toBe(mode === 'LIVE' ? 'EXIT_ONLY' : mode);
      const commandCount = commandsFromAudit(h.engine).length;
      expect(commandCount).toBe(mode === 'LIVE' ? 1 : 0);
    }
  });

  it('STOPPING only permits cancellation/reconciliation of existing orders', async () => {
    const h = makeHarness({
      mode: 'LIVE',
      seed: (state) => {
        seedBuyOrder(state, {
          orderId: 'SEED-BUY',
          ticker: 'KX-A',
          gameId: 'GAME-A',
          status: 'PENDING'
        });
        seedPosition(state, {
          ticker: 'KX-A',
          gameId: 'GAME-A',
          qty: 6,
          stopLatched: true,
          exitState: 'LATCHED'
        });
        seedSellOrder(state, {
          orderId: 'SEED-SELL',
          ticker: 'KX-A',
          gameId: 'GAME-A',
          qty: 6
        });
      },
      adapterOptions: { defaultBehavior: 'none' }
    });

    const stop = await h.driver.operator('STOP', T0 + 100);
    expect(stop.code).toBe('MODE_STOPPING');
    expect(h.engine.exportState().mode).toBe('STOPPING');
    const stopCommands = commandsFromAudit(h.engine);
    expect(stopCommands).toHaveLength(2);
    expect(stopCommands.every((command) => command.type === 'CANCEL_ORDER' || command.type === 'RECONCILE_ORDER')).toBe(true);

    const secondStop = await h.driver.operator('STOP', T0 + 200);
    expect(secondStop.commands).toHaveLength(0);
    expect(commandsFromAudit(h.engine)).toHaveLength(2);

    const crossing = await armAndCross(h.driver, 'KX-B', T0 + 300);
    expect(submits(crossing.cross.commands)).toHaveLength(0);
    const exitBook = await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 400);
    expect(submits(exitBook.commands)).toHaveLength(0);
  });

  it('OFF and DEMO never emit simulated production-write commands', async () => {
    for (const mode of ['OFF', 'DEMO'] as const) {
      const h = makeHarness({
        mode,
        seed: (state) => {
          seedBuyOrder(state, {
            orderId: `SEED-${mode}`,
            ticker: 'KX-A',
            gameId: 'GAME-A',
            status: 'PENDING'
          });
          seedPosition(state, {
            ticker: 'KX-A',
            gameId: 'GAME-A',
            qty: 6,
            stopLatched: true,
            exitState: 'LATCHED'
          });
        },
        adapterOptions: { defaultBehavior: 'none' }
      });
      await h.driver.operator('PAUSE', T0 + 100);
      await h.driver.operator('STOP', T0 + 200);
      await armAndCross(h.driver, 'KX-B', T0 + 300);
      await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 500);
      expect(commandsFromAudit(h.engine)).toHaveLength(0);
      expect(h.engine.exportState().mode).toBe(mode);
    }
  });

  it('verified loss equality triggers RISK_HALTED; one cent better does not', async () => {
    const equality = makeHarness({
      mode: 'LIVE',
      seed: (state) => {
        state.cashCents = 40000;
        state.baselines.E0_cents = 50000;
        state.baselines.D_cents = 50000;
      }
    });
    const halt = await equality.driver.valuation(7500, T0 + 100);
    expect(halt.code).toBe('RISK_HALTED');
    let state = equality.engine.exportState();
    expect(state.riskHalted).toBe(true);
    expect(state.mode).toBe('EXIT_ONLY');

    const better = makeHarness({
      mode: 'LIVE',
      seed: (s) => {
        s.cashCents = 40000;
        s.baselines.E0_cents = 50000;
        s.baselines.D_cents = 50000;
      }
    });
    const noHalt = await better.driver.valuation(7600, T0 + 100);
    expect(noHalt.code).toBe('LOSS_OK');
    state = better.engine.exportState();
    expect(state.riskHalted).toBe(false);
    expect(state.mode).toBe('LIVE');
  });

  it('a $100 external allocation plus matching cash increase cannot hide the loss', async () => {
    const h = makeHarness({
      mode: 'LIVE',
      seed: (state) => {
        state.cashCents = 40000;
        state.baselines.E0_cents = 50000;
      }
    });
    await h.engine.applyExternalAllocation(10000, T0 + 50);
    let state = h.engine.exportState();
    expect(state.cashCents).toBe(50000);
    expect(state.externalNetFlowCents).toBe(10000);
    const halt = await h.driver.valuation(7500, T0 + 100);
    expect(halt.code).toBe('RISK_HALTED');
    state = h.engine.exportState();
    expect(state.riskHalted).toBe(true);
  });

  it('the halt survives save/load, blocks buys, keeps untriggered positions and cannot be cleared by deposits', async () => {
    const h = makeHarness({
      mode: 'LIVE',
      seed: (state) => {
        state.cashCents = 40000;
        state.baselines.E0_cents = 50000;
        seedPosition(state, {
          ticker: 'KX-A',
          gameId: 'GAME-A',
          qty: 6,
          stopLatched: false,
          exitState: 'NONE'
        });
      }
    });
    await h.driver.valuation(7500, T0 + 100);
    let state = h.engine.exportState();
    expect(state.riskHalted).toBe(true);
    expect(state.mode).toBe('EXIT_ONLY');
    expect(state.positions['KX-A']?.qty).toBe(6);
    expect(state.positions['KX-A']?.stopLatched).toBe(false);

    const saved = h.engine.save();
    const clock = new ManualClock(T0 + 200);
    const adapter = new ScriptedExchangeAdapter({ feeCentsPerContract: 1, defaultBehavior: 'auto' });
    const loaded = KairosEngine.fromSerialized(saved, { clock, adapter });
    state = loaded.exportState();
    expect(state.riskHalted).toBe(true);
    expect(state.positions['KX-A']?.qty).toBe(6);

    // A price rebound cannot clear the halt.
    await loaded.handleValuation({ netLiquidationCents: 50000, receivedAtMs: T0 + 300 });
    expect(loaded.exportState().riskHalted).toBe(true);

    // A deposit cannot clear the halt either.
    await loaded.applyExternalAllocation(10000, T0 + 400);
    expect(loaded.exportState().riskHalted).toBe(true);

    // New buys are blocked even if the mode were LIVE.
    const liveHalted = makeHarness({ mode: 'LIVE', riskHalted: true });
    const attempted = await armAndCross(liveHalted.driver, 'KX-A', T0);
    expect(attempted.cross.code).toBe('RISK_HALTED');
    expect(submits(attempted.cross.commands)).toHaveLength(0);
  });

  it('a halt preserves latched exits where the resulting mode permits them', async () => {
    const h = makeHarness({
      mode: 'LIVE',
      seed: (state) => {
        state.cashCents = 40000;
        state.baselines.E0_cents = 50000;
        seedPosition(state, {
          ticker: 'KX-A',
          gameId: 'GAME-A',
          qty: 6,
          stopLatched: true,
          exitState: 'LATCHED'
        });
      }
    });
    await h.driver.valuation(7500, T0 + 100);
    expect(h.engine.exportState().mode).toBe('EXIT_ONLY');
    const exit = await h.driver.book('KX-A', [[78, 10]], [[20, 10]], T0 + 500);
    expect(submits(exit.commands)).toHaveLength(1);
    expect(h.engine.exportState().positions['KX-A']).toBeUndefined();
  });
});
