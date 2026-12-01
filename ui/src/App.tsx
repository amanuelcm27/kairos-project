import { useEffect, useState } from 'react';
import type { ExitState, Mode, ReplayExport } from './types.js';

const MODE_COPY: Record<Mode, { label: string; tone: string; detail: string }> = {
  LIVE: { label: 'LIVE (simulated)', tone: 'live', detail: 'Guarded buys and verified exits are permitted.' },
  EXIT_ONLY: { label: 'EXIT-ONLY', tone: 'warn', detail: 'New buys blocked; approved exits continue.' },
  OFF: { label: 'OFF', tone: 'off', detail: 'No simulated production-write commands.' },
  DEMO: { label: 'DEMO', tone: 'demo', detail: 'Separate ledger; no production management.' },
  STOPPING: { label: 'STOPPING', tone: 'danger', detail: 'Cancellation/reconciliation only.' }
};

const EXIT_COPY: Record<ExitState, string> = {
  NONE: 'No stop trigger',
  LATCHED: 'Stop latched',
  SELL_PENDING: 'Sell pending',
  SELL_UNKNOWN: 'Sell UNKNOWN',
  CLOSED: 'Closed'
};

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function price(cents: number | null): string {
  return cents === null ? '—' : `${cents}¢`;
}

function utc(ms: number): string {
  return `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

function humanize(code: string): string {
  return code
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function App() {
  const [data, setData] = useState<ReplayExport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${import.meta.env.BASE_URL}replay-export.json`, {
      cache: 'no-store',
      signal: controller.signal
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status} loading replay-export.json`);
        return (await response.json()) as ReplayExport;
      })
      .then((value) => {
        if (value.schemaVersion !== 1) throw new Error('Unsupported replay export schema');
        setData(value);
      })
      .catch((reason: unknown) => {
        if ((reason as { name?: string }).name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => controller.abort();
  }, []);

  if (error) {
    return (
      <main className="app centered">
        <section className="empty-card">
          <div className="eyebrow">KAIROS / SIMULATED REPLAY</div>
          <h1>No replay snapshot loaded</h1>
          <p>{error}</p>
          <p>Generate the representative export, then reload this page:</p>
          <code>npm run replay</code>
          <p className="muted">
            The panel is read-only. It never connects to an exchange, holds credentials, or emits orders.
          </p>
        </section>
      </main>
    );
  }

  if (!data) {
    return (
      <main className="app centered">
        <div className="loading">Loading local replay snapshot…</div>
      </main>
    );
  }

  const { view, scenario, generatedAtMs, summary } = data;
  const mode = MODE_COPY[view.mode];
  const fillPct = Math.min(100, (view.filledBuysToday / view.maxFilledBuysPerDay) * 100);

  return (
    <main className="app">
      <header className="hero">
        <div>
          <div className="eyebrow">KAIROS / CANDIDATE SIMULATION</div>
          <h1>Safe trading replay</h1>
          <p className="lede">
            Read-only JSON snapshot of a scripted local exchange run. Every market, fill and amount below is
            synthetic. No production or exchange-demo connection exists.
          </p>
        </div>
        <div className="hero-meta">
          <span className="simulated-pill">SIMULATED</span>
          <div className="hero-scenario">{scenario}</div>
          <div className="muted">Day {view.dayUtc}</div>
          <div className="muted">Exported {utc(generatedAtMs)}</div>
        </div>
      </header>

      <div className="banner-row">
        <div className={`mode-banner tone-${mode.tone}`}>
          <span className="mode-dot" />
          <strong>{mode.label}</strong>
          <span>{mode.detail}</span>
        </div>
        {view.riskHalted && (
          <div className="alert tone-danger">
            <strong>RISK_HALTED</strong>
            <span>Verified loss reached the 5% threshold. New buys stay blocked until an authorised review.</span>
          </div>
        )}
        {view.recoveryRequired && (
          <div className="alert tone-warn">
            <strong>Recovery gate</strong>
            <span>State was reconstructed. A simulated RESUME is required before new entries.</span>
          </div>
        )}
      </div>

      <section className="metrics" aria-label="Simulation state">
        <article className="card metric-card">
          <div className="metric-label">Simulated mode</div>
          <div className="metric-value mode-value">{view.mode}</div>
          <div className="metric-foot">{view.riskHalted ? 'Risk halted' : 'No verified loss halt'}</div>
        </article>

        <article className="card metric-card">
          <div className="metric-label">Filled buys today</div>
          <div className="metric-value">
            {view.filledBuysToday}
            <span className="metric-suffix">/ {view.maxFilledBuysPerDay}</span>
          </div>
          <div className="progress" aria-hidden="true">
            <span style={{ width: `${fillPct}%` }} />
          </div>
          <div className="metric-foot">One count per distinct buy order with a positive fill</div>
        </article>

        <article className="card metric-card cash-card">
          <div className="metric-label">Cash / reservations</div>
          <div className="cash-row">
            <span>Total C</span>
            <strong>{dollars(view.cash.totalCents)}</strong>
          </div>
          <div className="cash-row">
            <span>Reserved</span>
            <strong>{dollars(view.cash.reservedCents)}</strong>
          </div>
          <div className="cash-row free">
            <span>Free</span>
            <strong>{dollars(view.cash.freeCents)}</strong>
          </div>
        </article>

        <article className="card metric-card">
          <div className="metric-label">Held quantity</div>
          <div className="metric-value">
            {view.heldQty}
            <span className="metric-suffix">contracts</span>
          </div>
          <div className="kv">
            <span>Stop reference</span>
            <strong>{price(view.stopReferenceCents)}</strong>
          </div>
          <div className="kv">
            <span>Exit state</span>
            <strong>{view.exitState ? EXIT_COPY[view.exitState] : 'None'}</strong>
          </div>
        </article>
      </section>

      <section className="content-grid">
        <article className="card">
          <div className="card-heading">
            <h2>Entry-block reasons</h2>
            <span className="count-pill">{view.entryBlockReasons.length}</span>
          </div>
          {view.entryBlockReasons.length === 0 ? (
            <p className="muted">No entry attempts were blocked in this replay.</p>
          ) : (
            <ul className="block-list">
              {[...view.entryBlockReasons].reverse().map((block, index) => (
                <li key={`${block.ticker}-${block.atMs}-${index}`}>
                  <div>
                    <strong>{block.ticker}</strong>
                    <div className="reason">{humanize(block.reason)}</div>
                  </div>
                  <time>{utc(block.atMs).slice(11, 19)}</time>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="card">
          <div className="card-heading">
            <h2>Recent commands</h2>
            <span className="count-pill">{summary.commands}</span>
          </div>
          {view.lastCommands.length === 0 ? (
            <p className="muted">No write commands in this replay.</p>
          ) : (
            <ul className="command-list">
              {[...view.lastCommands].reverse().map((command, index) => (
                <li key={`${command.type}-${command.atMs}-${index}`}>
                  <span className="command-type">{command.type}</span>
                  <span className="command-text">{command.message}</span>
                  <time>{utc(command.atMs).slice(11, 19)}</time>
                </li>
              ))}
            </ul>
          )}
        </article>
      </section>

      <section className="card positions-card">
        <div className="card-heading">
          <h2>Positions</h2>
          <span className="muted">Original B_entry values are immutable across saves and rebounds</span>
        </div>
        {view.positions.length === 0 ? (
          <p className="muted">No open simulated positions.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Contract</th>
                  <th>Game</th>
                  <th className="numeric">Held</th>
                  <th className="numeric">Entry cost</th>
                  <th className="numeric">Stop reference</th>
                  <th>Exit state</th>
                  <th>Latched</th>
                </tr>
              </thead>
              <tbody>
                {view.positions.map((position) => (
                  <tr key={position.ticker}>
                    <td>
                      <strong>{position.ticker}</strong>
                    </td>
                    <td className="muted">{position.gameId}</td>
                    <td className="numeric">{position.heldQty}</td>
                    <td className="numeric">{dollars(position.costBasisCents)}</td>
                    <td className="numeric">{price(position.stopReferenceCents)}</td>
                    <td>
                      <span className={`exit-pill ${position.exitState.toLowerCase()}`}>
                        {EXIT_COPY[position.exitState]}
                      </span>
                    </td>
                    <td>{position.stopLatched ? 'Yes' : 'No'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <footer className="footer">
        <span>
          Snapshot contains {summary.events} accepted/trace events, {summary.commands} commands and{' '}
          {summary.entryBlocks} entry blocks.
        </span>
        <span>Read-only • local JSON • no control buttons • no live data</span>
      </footer>
    </main>
  );
}
