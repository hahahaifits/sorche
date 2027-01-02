import { useEffect, useState } from 'react';
import { useBoardStore, type ConnectionStatus } from '../store/board-store';

const connectionStyles: Record<
  ConnectionStatus,
  { label: string; dot: string; badge: string }
> = {
  connected: {
    label: 'CONNECTED',
    dot: 'bg-emerald-400',
    badge: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
  },
  resyncing: {
    label: 'RESYNCING',
    dot: 'bg-amber-400',
    badge: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
  },
  connecting: {
    label: 'CONNECTING',
    dot: 'bg-sky-400',
    badge: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
  },
  disconnected: {
    label: 'DISCONNECTED',
    dot: 'bg-rose-400',
    badge: 'border-rose-500/40 bg-rose-500/10 text-rose-300',
  },
};

export function TopBar() {
  const connectionStatus = useBoardStore((state) => state.connectionStatus);
  const lastSeq = useBoardStore((state) => state.lastSeq);
  const viewMode = useBoardStore((state) => state.viewMode);
  const setViewMode = useBoardStore((state) => state.setViewMode);
  const health = useBoardStore((state) => state.health);
  const activeRunId = useBoardStore((state) => state.activeRunId);
  const fetchHealth = useBoardStore((state) => state.fetchHealth);
  const fetchRunSummary = useBoardStore((state) => state.fetchRunSummary);
  const lastError = useBoardStore((state) => state.lastError);
  const scopesById = useBoardStore((state) => state.scopesById);
  const [runInput, setRunInput] = useState(activeRunId ?? '');

  useEffect(() => {
    if (activeRunId !== null) setRunInput(activeRunId);
  }, [activeRunId]);

  const activeScopes = Object.values(scopesById).filter(
    (scope) => scope.status === '=ACT',
  ).length;
  const activeLanes = health?.activeLanes ?? activeScopes;
  const connection = connectionStyles[connectionStatus];

  const refresh = (): void => {
    void fetchHealth().catch(() => {});
    if (activeRunId && activeRunId.trim() !== '') {
      void fetchRunSummary(activeRunId).catch(() => {});
    }
  };

  const loadRun = (): void => {
    const runId = runInput.trim();
    if (runId === '') return;
    void fetchRunSummary(runId).catch(() => {});
  };

  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-zinc-800 bg-zinc-950/95 px-3 text-xs">
      <div className="flex items-center gap-2 pr-2">
        <div className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-900 font-mono text-[10px] font-bold text-sky-400">
          SO
        </div>
        <div className="leading-tight">
          <div className="font-semibold tracking-wide text-zinc-100">
            SOrche Control Plane
          </div>
          <div className="font-mono text-[10px] text-zinc-500">
            v{health?.version ?? '0.18.0'}
          </div>
        </div>
      </div>

      <div
        className={`flex items-center gap-1.5 rounded border px-2 py-1 font-mono text-[10px] font-semibold tracking-wider ${connection.badge}`}
        title={`Board websocket: ${connectionStatus}`}
      >
        <span
          className={`h-1.5 w-1.5 rounded-full ${connection.dot} ${
            connectionStatus === 'resyncing' ||
            connectionStatus === 'connecting'
              ? 'animate-pulse'
              : ''
          }`}
        />
        {connection.label}
      </div>

      <div
        className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-[10px] text-zinc-400"
        title="Last applied board event sequence"
      >
        seq <span className="text-zinc-100">{lastSeq}</span>
      </div>

      <div
        className={`flex items-center gap-1.5 rounded border px-2 py-1 font-mono text-[10px] font-semibold tracking-wider ${
          health?.parallelEnabled
            ? 'border-violet-500/40 bg-violet-500/10 text-violet-300'
            : 'border-zinc-700 bg-zinc-900 text-zinc-400'
        }`}
        title="Scheduler parallel mode"
      >
        {health?.parallelEnabled ? 'PARALLEL' : 'SERIAL'}
        <span className="h-3 w-px bg-zinc-700" />
        <span className="text-zinc-300">{activeLanes}</span>
        <span className="font-normal text-zinc-500">lanes</span>
      </div>

      <div className="ml-auto flex items-center gap-2">
        <div className="flex items-center rounded border border-zinc-800 bg-zinc-900 p-0.5">
          <button
            type="button"
            onClick={() => setViewMode('scopes')}
            className={`rounded px-2 py-1 font-medium transition-colors ${
              viewMode === 'scopes'
                ? 'bg-zinc-700 text-zinc-50'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Scope Board
          </button>
          <button
            type="button"
            onClick={() => setViewMode('pipeline')}
            className={`rounded px-2 py-1 font-medium transition-colors ${
              viewMode === 'pipeline'
                ? 'bg-zinc-700 text-zinc-50'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Pipeline Flow
          </button>
        </div>

        <div className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5">
          <label
            htmlFor="run-id-input"
            className="font-mono text-[10px] uppercase tracking-wider text-zinc-500"
          >
            Run
          </label>
          <input
            id="run-id-input"
            value={runInput}
            onChange={(event) => setRunInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') loadRun();
            }}
            placeholder="run-id"
            spellCheck={false}
            className="w-36 bg-transparent px-1 py-0.5 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:outline-none"
          />
          <button
            type="button"
            onClick={loadRun}
            disabled={runInput.trim() === ''}
            className="rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-500 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Load
          </button>
        </div>

        <button
          type="button"
          onClick={refresh}
          title={
            lastError
              ? `Last error: ${lastError}`
              : 'Refresh health and active run summary'
          }
          className={`rounded border px-2 py-1 font-medium transition-colors ${
            lastError
              ? 'border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20'
              : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500 hover:text-zinc-100'
          }`}
        >
          Refresh
        </button>
      </div>
    </header>
  );
}
