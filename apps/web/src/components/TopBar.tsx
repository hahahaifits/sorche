import { useEffect, useState } from 'react';
import { pickProjectFolder } from '../lib/desktop-bridge';
import {
  useBoardStore,
  type ConnectionStatus,
  type RunLifecycleStatus,
} from '../store/board-store';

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

const runStatusStyles: Record<
  RunLifecycleStatus,
  { label: string; badge: string; dot: string }
> = {
  idle: {
    label: 'IDLE',
    badge: 'border-zinc-700 bg-zinc-900 text-zinc-400',
    dot: 'bg-zinc-500',
  },
  running: {
    label: 'RUNNING',
    badge: 'border-amber-400/40 bg-amber-500/10 text-amber-300',
    dot: 'bg-amber-400 animate-pulse',
  },
  paused: {
    label: 'PAUSED',
    badge: 'border-sky-400/40 bg-sky-500/10 text-sky-300',
    dot: 'bg-sky-400',
  },
  completed: {
    label: 'COMPLETED',
    badge: 'border-emerald-400/40 bg-emerald-500/10 text-emerald-300',
    dot: 'bg-emerald-400',
  },
  aborted: {
    label: 'ABORTED',
    badge: 'border-rose-400/40 bg-rose-500/10 text-rose-300',
    dot: 'bg-rose-400',
  },
  error: {
    label: 'ERROR',
    badge: 'border-rose-500/50 bg-rose-500/15 text-rose-300',
    dot: 'bg-rose-500',
  },
};

function basename(path: string | null): string {
  if (!path) return 'No project';
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function TopBar() {
  const connectionStatus = useBoardStore((state) => state.connectionStatus);
  const lastSeq = useBoardStore((state) => state.lastSeq);
  const viewMode = useBoardStore((state) => state.viewMode);
  const setViewMode = useBoardStore((state) => state.setViewMode);
  const health = useBoardStore((state) => state.health);
  const workspace = useBoardStore((state) => state.workspace);
  const runStatus = useBoardStore((state) => state.runStatus);
  const runs = useBoardStore((state) => state.runs);
  const activeRunId = useBoardStore((state) => state.activeRunId);
  const lastError = useBoardStore((state) => state.lastError);
  const setCreateScopeOpen = useBoardStore(
    (state) => state.setCreateScopeOpen,
  );
  const setActiveRunId = useBoardStore((state) => state.setActiveRunId);
  const closeWorkspace = useBoardStore((state) => state.closeWorkspace);
  const openWorkspace = useBoardStore((state) => state.openWorkspace);
  const startRun = useBoardStore((state) => state.startRun);
  const pauseRun = useBoardStore((state) => state.pauseRun);
  const resumeRun = useBoardStore((state) => state.resumeRun);
  const abortRun = useBoardStore((state) => state.abortRun);
  const fetchHealth = useBoardStore((state) => state.fetchHealth);
  const fetchWorkspace = useBoardStore((state) => state.fetchWorkspace);
  const fetchInitialSnapshot = useBoardStore(
    (state) => state.fetchInitialSnapshot,
  );
  const fetchRunStatus = useBoardStore((state) => state.fetchRunStatus);
  const fetchRuns = useBoardStore((state) => state.fetchRuns);
  const fetchRunSummary = useBoardStore((state) => state.fetchRunSummary);
  const loadRunEvents = useBoardStore((state) => state.loadRunEvents);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [manualRunId, setManualRunId] = useState(activeRunId ?? '');

  useEffect(() => {
    if (activeRunId !== null) setManualRunId(activeRunId);
  }, [activeRunId]);

  const connection = connectionStyles[connectionStatus];
  const statusStyle = runStatusStyles[runStatus.status];
  const isRunning = runStatus.status === 'running';
  const isPaused = runStatus.status === 'paused';
  const isBusy = isRunning || isPaused;
  const configuredProviders = workspace?.providerIds.length ?? 0;
  const runOptions = runs.map((run) => run.runId);
  if (activeRunId && !runOptions.includes(activeRunId)) {
    runOptions.unshift(activeRunId);
  }

  const selectRun = (runId: string): void => {
    const trimmed = runId.trim();
    if (trimmed === '') return;
    setActiveRunId(trimmed);
    void fetchRunSummary(trimmed).catch(() => {});
    void loadRunEvents(trimmed).catch(() => {});
  };

  const handleSwitchProject = async (): Promise<void> => {
    setSwitcherOpen(false);
    try {
      const picked = await pickProjectFolder();
      if (picked) {
        await openWorkspace(picked);
      } else {
        await closeWorkspace();
      }
    } catch {
      // workspaceError surfaces on the welcome screen
    }
  };

  const handleCloseWorkspace = async (): Promise<void> => {
    setSwitcherOpen(false);
    try {
      await closeWorkspace();
    } catch {
      // workspaceError surfaces on the welcome screen
    }
  };

  const refresh = (): void => {
    void fetchHealth().catch(() => {});
    void fetchWorkspace().catch(() => {});
    void fetchRunStatus().catch(() => {});
    void fetchRuns().catch(() => {});
    if (workspace?.opened) {
      void fetchInitialSnapshot().catch(() => {});
    }
    if (activeRunId && activeRunId.trim() !== '') {
      void fetchRunSummary(activeRunId).catch(() => {});
      void loadRunEvents(activeRunId).catch(() => {});
    }
  };

  return (
    <header className="relative flex h-14 shrink-0 items-center gap-3 border-b border-zinc-800 bg-zinc-950/95 px-3 text-xs">
      <div className="relative flex items-center gap-2 pr-2">
        <div className="flex h-7 w-7 items-center justify-center rounded border border-emerald-500/40 bg-emerald-500/10 font-mono text-[10px] font-bold text-emerald-300">
          SO
        </div>
        <div className="leading-tight">
          <div className="font-semibold tracking-wide text-zinc-100">
            SOrche Studio
          </div>
          <div className="font-mono text-[9px] text-zinc-500">
            v{health?.version ?? '0.19.0'}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setSwitcherOpen((open) => !open)}
          title={workspace?.projectRoot ?? 'No project open'}
          className="ml-1 flex max-w-[240px] items-center gap-2 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-left hover:border-zinc-600"
        >
          <span className="min-w-0">
            <span className="block truncate font-mono text-[11px] font-medium text-zinc-100">
              {basename(workspace?.projectRoot ?? null)}
            </span>
            <span className="block max-w-[190px] truncate font-mono text-[9px] text-zinc-500">
              {workspace?.projectRoot ?? 'choose project'}
            </span>
          </span>
          <span className="font-mono text-[9px] text-zinc-500">▾</span>
        </button>

        <span
          className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400"
          title="Configured providers"
        >
          {configuredProviders} providers
        </span>

        {switcherOpen ? (
          <div className="absolute left-10 top-12 z-50 w-72 rounded-lg border border-zinc-700 bg-zinc-950 p-2 shadow-2xl">
            <div
              className="truncate rounded bg-zinc-900 px-2 py-1.5 font-mono text-[10px] text-zinc-400"
              title={workspace?.projectRoot ?? ''}
            >
              {workspace?.projectRoot ?? 'No project open'}
            </div>
            <button
              type="button"
              onClick={() => {
                void handleSwitchProject();
              }}
              className="mt-1.5 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-left text-[11px] text-zinc-200 hover:border-emerald-500/40 hover:text-emerald-200"
            >
              Switch Project…
            </button>
            <button
              type="button"
              onClick={() => {
                void handleCloseWorkspace();
              }}
              className="mt-1 w-full rounded border border-zinc-800 px-2 py-1.5 text-left text-[11px] text-rose-300 hover:border-rose-500/40 hover:bg-rose-500/10"
            >
              Close Workspace
            </button>
          </div>
        ) : null}
      </div>

      <div className="flex items-center gap-1.5 border-l border-zinc-800 pl-3">
        <span
          className={`flex items-center gap-1.5 rounded border px-2 py-1 font-mono text-[10px] font-semibold tracking-wider ${statusStyle.badge}`}
          title={runStatus.lastError ?? `Run status: ${runStatus.status}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${statusStyle.dot}`} />
          {statusStyle.label}
        </span>

        {isPaused ? (
          <button
            type="button"
            onClick={() => {
              void resumeRun().catch(() => {});
            }}
            className="rounded border border-emerald-500/50 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25"
          >
            Resume
          </button>
        ) : (
          <button
            type="button"
            disabled={isRunning}
            onClick={() => {
              void startRun().catch(() => {});
            }}
            className="rounded border border-emerald-500/50 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Start Run
          </button>
        )}

        {isRunning ? (
          <button
            type="button"
            onClick={() => {
              void pauseRun().catch(() => {});
            }}
            className="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-200 hover:bg-sky-500/20"
          >
            Pause
          </button>
        ) : null}

        {isBusy ? (
          <button
            type="button"
            onClick={() => {
              void abortRun().catch(() => {});
            }}
            className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20"
          >
            Abort
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => setCreateScopeOpen(true)}
          className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:border-zinc-500 hover:text-zinc-50"
        >
          + New Scope
        </button>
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
            htmlFor="run-select"
            className="font-mono text-[9px] uppercase tracking-wider text-zinc-500"
          >
            Run
          </label>
          <select
            id="run-select"
            value={activeRunId ?? ''}
            onChange={(event) => selectRun(event.target.value)}
            className="max-w-[150px] bg-transparent py-0.5 font-mono text-[10px] text-zinc-200 focus:outline-none"
          >
            <option value="" className="bg-zinc-900">
              select run…
            </option>
            {runOptions.map((runId) => (
              <option key={runId} value={runId} className="bg-zinc-900">
                {runId}
              </option>
            ))}
          </select>
          <input
            value={manualRunId}
            onChange={(event) => setManualRunId(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') selectRun(manualRunId);
            }}
            placeholder="manual id"
            spellCheck={false}
            className="w-20 border-l border-zinc-800 bg-transparent px-1 py-0.5 font-mono text-[10px] text-zinc-200 placeholder:text-zinc-600 focus:outline-none"
          />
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

        <button
          type="button"
          onClick={refresh}
          title={
            lastError
              ? `Last error: ${lastError}`
              : 'Refresh health, workspace, board, runs, and selected telemetry'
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
