import { useEffect, useState } from 'react';
import type { ExitState, Mode, ReplayExport } from './types.js';

const MODE_COPY: Record<Mode, { label: string; detail: string; tone: string }> = {
  LIVE: { label: 'Live', detail: 'Entries and exits enabled', tone: 'ok' },
  EXIT_ONLY: { label: 'Exit only', detail: 'New entries blocked', tone: 'warn' },
  OFF: { label: 'Paused', detail: 'Strategy paused', tone: 'muted' },
  DEMO: { label: 'Demo', detail: 'Demonstration ledger', tone: 'info' },
  STOPPING: { label: 'Stopping', detail: 'Cancellations only', tone: 'danger' }
};

const EXIT_COPY: Record<ExitState, string> = {
  NONE: 'No stop trigger',
  LATCHED: 'Stop latched',
  SELL_PENDING: 'Sell pending',
  SELL_UNKNOWN: 'Sell unknown',
  CLOSED: 'Closed'
};

const COMMAND_LABEL: Record<string, string> = {
  SUBMIT_BUY: 'Buy',
  SUBMIT_SELL: 'Sell',
  CANCEL_ORDER: 'Cancel',
  RECONCILE_ORDER: 'Reconcile'
};

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function dollars(cents: number): string {
  return USD.format(cents / 100);
}

function price(cents: number | null): string {
  return cents === null ? '—' : `${cents}¢`;
}

function utcTime(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

function humanize(code: string): string {
  return code
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function statusFor(view: ReplayExport['view']): { label: string; tone: string } {
  if (view.riskHalted) return { label: 'Risk halted', tone: 'danger' };
  if (view.recoveryRequired) return { label: 'Recovery required', tone: 'warn' };
  if (view.mode === 'LIVE') return { label: 'Operational', tone: 'ok' };
  if (view.mode === 'DEMO') return { label: 'Demo', tone: 'info' };
  const copy = MODE_COPY[view.mode];
  return { label: copy.label, tone: copy.tone };
}

type IconName = 'overview' | 'positions' | 'activity' | 'risk' | 'refresh';

function Icon({ name }: { name: IconName }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true
  };
  switch (name) {
    case 'overview':
      return (
        <svg {...common}>
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case 'positions':
      return (
        <svg {...common}>
          <path d="M4 7.5 12 3l8 4.5-8 4.5-8-4.5Z" />
          <path d="m4 12 8 4.5 8-4.5" />
          <path d="m4 16.5 8 4.5 8-4.5" />
        </svg>
      );
    case 'activity':
      return (
        <svg {...common}>
          <path d="M3 12h4l2.5-6 4 12 2.5-6h5" />
        </svg>
      );
    case 'risk':
      return (
        <svg {...common}>
          <path d="M12 3 4.5 6v6c0 4.4 3.1 7.6 7.5 9 4.4-1.4 7.5-4.6 7.5-9V6L12 3Z" />
          <path d="M12 9v4" />
          <path d="M12 16h.01" />
        </svg>
      );
    case 'refresh':
      return (
        <svg {...common}>
          <path d="M20 11a8 8 0 1 0-2.3 5.7" />
          <path d="M20 4v7h-7" />
        </svg>
      );
  }
}

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark">K</span>
      <span>
        <span className="brand-name">Kairos</span>
        <span className="brand-sub">Execution console</span>
      </span>
    </div>
  );
}

export function App() {
  const [data, setData] = useState<ReplayExport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [activeSection, setActiveSection] = useState('overview');

  useEffect(() => {
    const controller = new AbortController();
    setRefreshing(true);
    fetch(`${import.meta.env.BASE_URL}replay-export.json`, {
      cache: 'no-store',
      signal: controller.signal
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status} loading replay-export.json`);
        return (await response.json()) as ReplayExport;
      })
      .then((value) => {
        if (value.schemaVersion !== 1) throw new Error('Unsupported snapshot schema');
        setData(value);
        setError(null);
      })
      .catch((reason: unknown) => {
        if ((reason as { name?: string }).name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setRefreshing(false);
      });
    return () => controller.abort();
  }, [reloadToken]);

  useEffect(() => {
    if (!data) return;
    const sections = Array.from(document.querySelectorAll<HTMLElement>('section[id]'));
    const onScroll = () => {
      const marker = window.scrollY + 150;
      let current = sections[0]?.id ?? 'overview';
      for (const section of sections) {
        if (section.offsetTop <= marker) current = section.id;
      }
      setActiveSection(current);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [data]);

  if (error && !data) {
    return (
      <main className="standalone">
        <div className="standalone-card">
          <Brand />
          <h1>Snapshot unavailable</h1>
          <p>The console could not load the latest portfolio snapshot.</p>
          <div className="error-detail">{error}</div>
          <button className="btn" type="button" onClick={() => setReloadToken((value) => value + 1)}>
            <Icon name="refresh" />
            Try again
          </button>
        </div>
      </main>
    );
  }

  if (!data) {
    return (
      <main className="standalone">
        <div className="loading-card" aria-busy="true" aria-label="Loading portfolio">
          <Brand />
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-line" />
          <div className="skeleton-row">
            <div className="skeleton skeleton-block" />
            <div className="skeleton skeleton-block" />
            <div className="skeleton skeleton-block" />
          </div>
          <div className="skeleton skeleton-line" />
          <div className="skeleton skeleton-line short" />
        </div>
      </main>
    );
  }

  const { view, generatedAtMs, summary } = data;
  const mode = MODE_COPY[view.mode];
  const status = statusFor(view);
  const reservedPct = view.cash.totalCents > 0 ? (view.cash.reservedCents / view.cash.totalCents) * 100 : 0;
  const freePct = Math.max(0, 100 - reservedPct);
  const quotaPct = Math.min(100, (view.filledBuysToday / view.maxFilledBuysPerDay) * 100);
  const deployedCents = view.positions.reduce((total, position) => total + position.costBasisCents, 0);

  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand />

        <nav className="nav" aria-label="Sections">
          <span className="nav-label">Monitoring</span>
          <a className={`nav-item ${activeSection === 'overview' ? 'active' : ''}`} href="#overview">
            <Icon name="overview" />
            Overview
          </a>
          <a className={`nav-item ${activeSection === 'positions' ? 'active' : ''}`} href="#positions">
            <Icon name="positions" />
            Positions
          </a>
          <a className={`nav-item ${activeSection === 'risk' ? 'active' : ''}`} href="#risk">
            <Icon name="risk" />
            Risk &amp; limits
          </a>
          <a className={`nav-item ${activeSection === 'activity' ? 'active' : ''}`} href="#activity">
            <Icon name="activity" />
            Activity
          </a>
        </nav>

        <div className="sidebar-foot">
          <div className="session">
            <span className="session-label">Current session</span>
            <strong>{view.dayUtc}</strong>
            <span className="session-meta">UTC · {mode.label}</span>
          </div>
          <span className="build">Console v1.0.0</span>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="page-title">
            <div className="crumbs">
              <span>Trading</span>
              <span className="crumb-sep">/</span>
              <span className="crumb-current">Overview</span>
            </div>
            <h1>Portfolio overview</h1>
            <p className="page-sub">Execution state and open risk for the current UTC session.</p>
          </div>
          <div className="toolbar">
            <span className={`status-badge ${status.tone}`}>
              <span className="status-dot" />
              {status.label}
            </span>
            <span className="timestamp">As of {utcTime(generatedAtMs)} UTC</span>
            <button
              className="btn"
              type="button"
              onClick={() => setReloadToken((value) => value + 1)}
              disabled={refreshing}
            >
              <Icon name="refresh" />
              {refreshing ? 'Refreshing' : 'Refresh'}
            </button>
          </div>
        </header>

        {error && (
          <div className="alert danger" role="alert">
            <span className="alert-mark" />
            <div>
              <strong>Refresh failed</strong>
              <p>{error}</p>
            </div>
          </div>
        )}

        {view.riskHalted && (
          <div className="alert danger" role="alert">
            <span className="alert-mark" />
            <div>
              <strong>Risk limit reached</strong>
              <p>The loss threshold has been reached. New entries are blocked pending review.</p>
            </div>
          </div>
        )}

        {view.recoveryRequired && (
          <div className="alert warn" role="status">
            <span className="alert-mark" />
            <div>
              <strong>Recovery required</strong>
              <p>State was restored from a checkpoint. Confirm resume before new entries.</p>
            </div>
          </div>
        )}

        <section className="kpi-grid" id="overview" aria-label="Portfolio summary">
          <article className="kpi">
            <span className="kpi-label">Total cash</span>
            <span className="kpi-value">{dollars(view.cash.totalCents)}</span>
            <span className="kpi-foot">{dollars(deployedCents)} deployed at cost</span>
          </article>

          <article className="kpi">
            <span className="kpi-label">Available</span>
            <span className="kpi-value accent">{dollars(view.cash.freeCents)}</span>
            <span className="kpi-foot">{freePct.toFixed(1)}% of cash uncommitted</span>
          </article>

          <article className="kpi">
            <span className="kpi-label">Reserved</span>
            <span className="kpi-value">{dollars(view.cash.reservedCents)}</span>
            <span className="kpi-foot">Held against open buy orders</span>
          </article>

          <article className="kpi">
            <span className="kpi-label">Daily buy quota</span>
            <span className="kpi-value">
              {view.filledBuysToday}
              <span className="unit">/ {view.maxFilledBuysPerDay}</span>
            </span>
            <div className="progress" aria-hidden="true">
              <span style={{ width: `${quotaPct}%` }} />
            </div>
            <span className="kpi-foot">
              {Math.max(0, view.maxFilledBuysPerDay - view.filledBuysToday)} remaining today
            </span>
          </article>
        </section>

        <div className="dashboard-grid">
          <section className="panel" id="positions">
            <div className="panel-head">
              <div>
                <h2>Open positions</h2>
                <p>Exposure by contract with the active stop reference.</p>
              </div>
              <span className="chip">{view.positions.length} active</span>
            </div>
            {view.positions.length === 0 ? (
              <p className="empty">No open positions in this session.</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Contract</th>
                      <th>Game</th>
                      <th className="numeric">Held</th>
                      <th className="numeric">Entry cost</th>
                      <th className="numeric">Stop</th>
                      <th>Exit state</th>
                      <th className="numeric">Latched</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.positions.map((position) => (
                      <tr key={position.ticker}>
                        <td>
                          <div className="contract">
                            <span className="contract-mark">
                              {position.ticker.split('-').slice(-1)[0].slice(0, 2)}
                            </span>
                            <strong>{position.ticker}</strong>
                          </div>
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
                        <td className="numeric muted">{position.stopLatched ? 'Yes' : 'No'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel" id="risk">
            <div className="panel-head">
              <div>
                <h2>Risk &amp; limits</h2>
                <p>Session controls and capital allocation.</p>
              </div>
            </div>
            <div className="risk-body">
              <div className="risk-row">
                <span className="label">Mode</span>
                <span className={`mode-pill ${mode.tone}`}>{mode.label}</span>
              </div>
              <div className="risk-row">
                <span className="label">Open positions</span>
                <strong>{view.positions.length}</strong>
              </div>
              <div className="risk-row">
                <span className="label">Loss threshold</span>
                <strong className={view.riskHalted ? 'text-danger' : 'text-ok'}>
                  {view.riskHalted ? 'Halted' : 'Clear'}
                </strong>
              </div>
              <div className="risk-row">
                <span className="label">Held contracts</span>
                <strong>{view.heldQty}</strong>
              </div>
              <div className="risk-row">
                <span className="label">Recovery</span>
                <strong className={view.recoveryRequired ? 'text-warn' : 'text-ok'}>
                  {view.recoveryRequired ? 'Required' : 'Not required'}
                </strong>
              </div>
              <div className="risk-row">
                <span className="label">Deployed at cost</span>
                <strong>{dollars(deployedCents)}</strong>
              </div>

              <div className="allocation">
                <div className="allocation-head">
                  <span>Cash allocation</span>
                  <span>{reservedPct.toFixed(1)}% reserved</span>
                </div>
                <div className="alloc-bar" aria-hidden="true">
                  <span className="alloc-free" style={{ width: `${freePct}%` }} />
                  <span className="alloc-reserved" style={{ width: `${reservedPct}%` }} />
                </div>
                <div className="legend">
                  <span>
                    <i className="dot free" />
                    Free {dollars(view.cash.freeCents)}
                  </span>
                  <span>
                    <i className="dot reserved" />
                    Reserved {dollars(view.cash.reservedCents)}
                  </span>
                </div>
              </div>

              <div className="allocation">
                <div className="allocation-head">
                  <span>Daily buy quota</span>
                  <span>{quotaPct.toFixed(0)}% used</span>
                </div>
                <div className="progress" aria-hidden="true">
                  <span style={{ width: `${quotaPct}%` }} />
                </div>
                <div className="legend">
                  <span>
                    {view.filledBuysToday} of {view.maxFilledBuysPerDay} filled
                  </span>
                  <span>Resets 00:00 UTC</span>
                </div>
              </div>
            </div>
          </section>
        </div>

        <section className="activity-grid" id="activity">
          <article className="panel">
            <div className="panel-head">
              <div>
                <h2>Recent activity</h2>
                <p>Latest order and reconciliation commands.</p>
              </div>
              <span className="chip">{view.lastCommands.length}</span>
            </div>
            {view.lastCommands.length === 0 ? (
              <p className="empty">No commands recorded in this session.</p>
            ) : (
              <ul className="feed">
                {[...view.lastCommands].reverse().map((command, index) => {
                  const tone = command.type.includes('BUY')
                    ? 'buy'
                    : command.type.includes('SELL')
                      ? 'sell'
                      : command.type.includes('CANCEL')
                        ? 'cancel'
                        : 'neutral';
                  return (
                    <li key={`${command.type}-${command.atMs}-${index}`}>
                      <span className={`tag ${tone}`}>
                        {COMMAND_LABEL[command.type] ?? humanize(command.type)}
                      </span>
                      <span className="feed-body">
                        <span className="feed-text">{command.message}</span>
                        {(command.ticker || command.orderId) && (
                          <span className="feed-meta">
                            {[command.ticker, command.orderId].filter(Boolean).join(' · ')}
                          </span>
                        )}
                      </span>
                      <time>{utcTime(command.atMs)}</time>
                    </li>
                  );
                })}
              </ul>
            )}
          </article>

          <article className="panel">
            <div className="panel-head">
              <div>
                <h2>Blocked entries</h2>
                <p>Signals that did not reach submission.</p>
              </div>
              <span className="chip">{view.entryBlockReasons.length}</span>
            </div>
            {view.entryBlockReasons.length === 0 ? (
              <p className="empty">No entry attempts were blocked.</p>
            ) : (
              <ul className="blocks">
                {[...view.entryBlockReasons].reverse().map((block, index) => (
                  <li key={`${block.ticker}-${block.atMs}-${index}`}>
                    <span className="block-main">
                      <strong>{block.ticker}</strong>
                      <span className="block-reason">{humanize(block.reason)}</span>
                    </span>
                    <time>{utcTime(block.atMs)}</time>
                  </li>
                ))}
              </ul>
            )}
          </article>
        </section>

        <footer className="app-footer">
          <span>Kairos Execution Console</span>
          <span>
            {summary.events} events · {summary.commands} commands · {summary.entryBlocks} blocked
          </span>
          <span>Session {view.dayUtc} · UTC</span>
        </footer>
      </main>
    </div>
  );
}
