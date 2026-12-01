import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ScriptedExchangeAdapter, type AdapterProgram } from './adapters/scriptedExchange.js';
import { makeConfig } from './engine/config.js';
import { KairosEngine } from './engine/engine.js';
import type { Clock, ContractMeta, EngineEvent, Mode, ProfileConfig } from './engine/types.js';

interface ScenarioAdapter {
  defaultBehavior?: 'auto' | 'none';
  programs?: AdapterProgram[];
}

interface ScenarioStep {
  atMs: number;
  event?: EngineEvent;
  /** Events in this array are dispatched concurrently through the admission lock. */
  events?: EngineEvent[];
  label?: string;
}

interface Scenario {
  name: string;
  startAtMs: number;
  mode?: Mode;
  config?: Partial<ProfileConfig>;
  contracts?: ContractMeta[];
  adapter?: ScenarioAdapter;
  steps: ScenarioStep[];
}

class ReplayClock implements Clock {
  constructor(private time: number) {}
  now(): number {
    return this.time;
  }
  set(time: number): void {
    this.time = time;
  }
}

function parseArgs(argv: string[]): { input: string; out: string; uiOut?: string } {
  let input = 'fixtures/demo-scenario.json';
  let out = 'artifacts/replay-export.json';
  let uiOut: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--out') out = argv[++i] ?? out;
    else if (arg === '--ui-out') uiOut = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npm run replay -- [scenario.json] [--out path] [--ui-out path]');
      process.exit(0);
    } else if (!arg.startsWith('--')) input = arg;
  }
  return { input, out, uiOut };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const raw = await readFile(resolve(args.input), 'utf8');
  const scenario = JSON.parse(raw) as Scenario;
  if (!scenario.name || !Array.isArray(scenario.steps)) {
    throw new Error('Invalid scenario: name and steps are required');
  }

  const clock = new ReplayClock(scenario.startAtMs);
  const config = makeConfig(scenario.config ?? {});
  const adapter = new ScriptedExchangeAdapter({
    feeCentsPerContract: config.feeCentsPerContract,
    defaultBehavior: scenario.adapter?.defaultBehavior ?? 'auto',
    programs: scenario.adapter?.programs
  });
  const engine = KairosEngine.create(
    {
      nowMs: scenario.startAtMs,
      mode: scenario.mode ?? 'LIVE',
      contracts: scenario.contracts,
      config
    },
    { clock, adapter }
  );

  let processed = 0;
  for (const step of scenario.steps) {
    clock.set(step.atMs);
    const events = step.events ?? (step.event ? [step.event] : []);
    if (events.length === 0) {
      console.warn(`Step at ${step.atMs} has no event; skipping.`);
      continue;
    }
    if (events.length > 1) {
      const results = await Promise.all(events.map((event) => engine.process(event)));
      results.forEach((result) => {
        processed += 1;
        if (!result.accepted) {
          console.warn(`  ${step.label ?? 'concurrent'} -> ${result.code}: ${result.message}`);
        }
      });
    } else {
      const result = await engine.process(events[0]!);
      processed += 1;
      if (!result.accepted) {
        console.warn(`  ${step.label ?? events[0]!.type} -> ${result.code}: ${result.message}`);
      }
    }
  }

  const exportValue = engine.exportReplay(scenario.name);
  await writeJson(args.out, exportValue);
  if (args.uiOut) await writeJson(args.uiOut, exportValue);

  console.log('');
  console.log(`Replay: ${scenario.name}`);
  console.log(`Events processed: ${processed}`);
  console.log(`Mode: ${exportValue.view.mode}   riskHalted: ${exportValue.view.riskHalted}`);
  console.log(
    `Cash: $${(exportValue.view.cash.totalCents / 100).toFixed(2)}  reserved: $${(
      exportValue.view.cash.reservedCents / 100
    ).toFixed(2)}  free: $${(exportValue.view.cash.freeCents / 100).toFixed(2)}`
  );
  console.log(`Filled buys: ${exportValue.view.filledBuysToday}/${exportValue.view.maxFilledBuysPerDay}`);
  console.log(`Held qty: ${exportValue.view.heldQty}   stop reference: ${exportValue.view.stopReferenceCents ?? '-'}c`);
  console.log(`Commands: ${exportValue.summary.commands}   entry blocks: ${exportValue.summary.entryBlocks}`);
  console.log(`State/action trace written to ${resolve(args.out)}`);
  if (args.uiOut) console.log(`UI snapshot written to ${resolve(args.uiOut)}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
