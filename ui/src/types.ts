export type Mode = 'LIVE' | 'EXIT_ONLY' | 'OFF' | 'DEMO' | 'STOPPING';
export type ExitState = 'NONE' | 'LATCHED' | 'SELL_PENDING' | 'SELL_UNKNOWN' | 'CLOSED';

export interface UiPosition {
  ticker: string;
  gameId: string;
  heldQty: number;
  costBasisCents: number;
  stopReferenceCents: number;
  stopLatched: boolean;
  exitState: ExitState;
  sellRetryAtMs?: number;
  openedAtMs: number;
}

export interface UiEntryBlock {
  ticker: string;
  reason: string;
  atMs: number;
}

export interface ReplayExport {
  schemaVersion: 1;
  scenario: string;
  generatedAtMs: number;
  view: {
    generatedAtMs: number;
    simulated: true;
    mode: Mode;
    riskHalted: boolean;
    recoveryRequired: boolean;
    dayUtc: string;
    filledBuysToday: number;
    maxFilledBuysPerDay: number;
    maxContractSlots: number;
    cash: {
      totalCents: number;
      reservedCents: number;
      freeCents: number;
    };
    heldQty: number;
    stopReferenceCents: number | null;
    exitState: ExitState | null;
    positions: UiPosition[];
    entryBlockReasons: UiEntryBlock[];
    lastCommands: Array<{
      atMs: number;
      type: string;
      message: string;
      ticker?: string;
      orderId?: string;
    }>;
  };
  summary: {
    events: number;
    commands: number;
    entryBlocks: number;
  };
}
