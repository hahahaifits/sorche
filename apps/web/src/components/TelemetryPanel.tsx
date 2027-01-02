import { useState } from 'react';
import { useBoardStore } from '../store/board-store';

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  return `$${value.toFixed(value < 0.01 ? 6 : 4)}`;
}

function Metric({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: string;
}) {
  return (
    <div className="min-w-[104px] rounded border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5">
      <div className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">
        {label}
      </div>
      <div
        className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
          accent ?? 'text-zinc-100'
        }`}
      >
        {value}
      </div>
    </div>
  );
}

export function TelemetryPanel({
  embedded = false,
}: {
  embedded?: boolean;
} = {}) {
  const [collapsed, setCollapsed] = useState(false);
  const summary = useBoardStore((state) => state.runSummary);
  const activeRunId = useBoardStore((state) => state.activeRunId);

  const content = !summary ? (
    <div className="px-3 py-3 font-mono text-[11px] text-zinc-600">
      Select a run and press Refresh (or Load) to inspect telemetry.
    </div>
  ) : (
    <div className="flex flex-wrap items-stretch gap-2 px-3 py-2.5">
      <Metric
        label="Total spend"
        value={formatUsd(summary.totalSpendUsd ?? summary.totalCostUsd)}
        accent="text-emerald-300"
      />
      <Metric
        label="Cache hit"
        value={`${(summary.avgCacheHitRatio * 100).toFixed(1)}%`}
        accent={summary.cacheDecayDetected ? 'text-amber-300' : 'text-zinc-100'}
      />
      <Metric
        label="Cost / gate"
        value={formatUsd(summary.costPerPassedGate)}
        accent="text-sky-300"
      />
      <Metric
        label="Passed / failed gates"
        value={`${summary.passedGates} / ${summary.failedGates}`}
        accent={
          summary.failedGates > 0 ? 'text-rose-300' : 'text-emerald-300'
        }
      />
      <Metric
        label="Wasted tokens"
        value={summary.wastedTokens.toLocaleString('en-US')}
        accent={summary.wastedTokens > 0 ? 'text-amber-300' : 'text-zinc-100'}
      />
      <Metric
        label="Prompt tokens"
        value={summary.totalPromptTokens.toLocaleString('en-US')}
      />
      <div className="min-w-[220px] rounded border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5">
        <div className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">
          Tool footprint
        </div>
        <div className="mt-1 grid grid-cols-4 gap-2 font-mono text-[11px] text-zinc-300">
          <span>
            <span className="text-zinc-500">read </span>
            {summary.toolFootprint.read}
          </span>
          <span>
            <span className="text-zinc-500">edit </span>
            {summary.toolFootprint.edit}
          </span>
          <span>
            <span className="text-zinc-500">shell </span>
            {summary.toolFootprint.shell}
          </span>
          <span>
            <span className="text-zinc-500">search </span>
            {summary.toolFootprint.search}
          </span>
        </div>
      </div>
      {summary.cacheDecayDetected ? (
        <div className="flex items-center">
          <span className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 font-mono text-[10px] font-semibold text-amber-300">
            CACHE DECAY DETECTED
          </span>
        </div>
      ) : null}
    </div>
  );

  if (embedded) {
    return (
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-1.5">
          <span className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
            Run Telemetry
          </span>
          {activeRunId ? (
            <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              {activeRunId}
            </span>
          ) : (
            <span className="font-mono text-[10px] text-zinc-600">
              no run selected
            </span>
          )}
        </div>
        {content}
      </div>
    );
  }

  if (collapsed) {
    return (
      <div className="flex h-8 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-900/80 px-3">
        <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
          <span>Telemetry</span>
          {summary ? (
            <span className="text-zinc-300">
              {formatUsd(summary.totalCostUsd)} · pass {summary.passedGates} /
              fail {summary.failedGates}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="rounded border border-zinc-700 px-2 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-100"
        >
          Expand
        </button>
      </div>
    );
  }

  return (
    <section className="shrink-0 border-t border-zinc-800 bg-zinc-900/80">
      <div className="flex items-center justify-between border-b border-zinc-800/70 px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] uppercase tracking-widest text-zinc-400">
            Telemetry
          </span>
          {activeRunId ? (
            <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              {activeRunId}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          className="rounded border border-zinc-700 px-2 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-100"
        >
          Collapse
        </button>
      </div>
      {content}
    </section>
  );
}
