import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useBoardStore,
  type ActivityEvent,
  type DockTab,
} from '../store/board-store';
import { TelemetryPanel } from './TelemetryPanel';

const eventTypeTone: Record<string, string> = {
  usage: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
  gate: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
  status: 'border-zinc-600 bg-zinc-800 text-zinc-300',
  thought: 'border-violet-500/40 bg-violet-500/10 text-violet-300',
  read: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300',
  edit: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
  shell: 'border-orange-500/40 bg-orange-500/10 text-orange-300',
  search: 'border-indigo-500/40 bg-indigo-500/10 text-indigo-300',
  waste: 'border-rose-500/40 bg-rose-500/10 text-rose-300',
};

function formatTime(value: string): string {
  if (value === '') return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleTimeString('en-GB', { hour12: false });
}

function describeEvent(event: ActivityEvent): string {
  const payload = event.payload;
  const detailKeys = [
    'status',
    'phase',
    'sub_reason',
    'command',
    'path',
    'query',
    'error',
    'reason',
    'passed',
    'exitCode',
    'kind',
  ];
  const parts: string[] = [];
  for (const key of detailKeys) {
    const value = payload[key];
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      parts.push(`${key}=${String(value)}`);
    }
  }
  if (parts.length > 0) return parts.join(' · ').slice(0, 180);
  try {
    const compact = JSON.stringify(payload);
    return compact === '{}' ? '—' : compact.slice(0, 180);
  } catch {
    return '—';
  }
}

function ActivityRow({ event }: { event: ActivityEvent }) {
  const tone =
    eventTypeTone[event.event_type] ??
    'border-zinc-700 bg-zinc-900 text-zinc-400';
  const tokens =
    event.prompt_tokens + event.cached_tokens + event.completion_tokens;
  return (
    <div className="grid grid-cols-[72px_86px_132px_1fr_auto] items-center gap-2 border-b border-zinc-800/60 px-3 py-1 font-mono text-[10px] hover:bg-zinc-900/50">
      <span className="text-zinc-600">{formatTime(event.created_at)}</span>
      <span
        className={`w-fit rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase ${tone}`}
      >
        {event.event_type}
      </span>
      <span className="truncate text-zinc-400" title={event.scope_id ?? ''}>
        {event.scope_id ?? '—'}
      </span>
      <span className="truncate text-zinc-300" title={describeEvent(event)}>
        {describeEvent(event)}
      </span>
      <span className="flex items-center gap-2 whitespace-nowrap text-zinc-500">
        {tokens > 0 ? <span>{tokens.toLocaleString('en-US')} tok</span> : null}
        {event.estimated_cost_usd > 0 ? (
          <span className="text-emerald-400/80">
            ${event.estimated_cost_usd.toFixed(4)}
          </span>
        ) : null}
      </span>
    </div>
  );
}

export function BottomDock() {
  const [collapsed, setCollapsed] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [filterSelectedScope, setFilterSelectedScope] = useState(false);
  const dockTab = useBoardStore((state) => state.dockTab);
  const setDockTab = useBoardStore((state) => state.setDockTab);
  const activityEvents = useBoardStore((state) => state.activityEvents);
  const selectedScopeId = useBoardStore((state) => state.selectedScopeId);
  const activeRunId = useBoardStore((state) => state.activeRunId);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const visibleEvents = useMemo(() => {
    if (!filterSelectedScope || !selectedScopeId) return activityEvents;
    return activityEvents.filter((event) => event.scope_id === selectedScopeId);
  }, [activityEvents, filterSelectedScope, selectedScopeId]);

  useEffect(() => {
    if (!autoScroll || collapsed || dockTab !== 'activity') return;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [visibleEvents.length, autoScroll, collapsed, dockTab]);

  if (collapsed) {
    return (
      <div className="flex h-8 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-900/90 px-3">
        <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
          <span>{dockTab === 'activity' ? 'Live Activity' : 'Telemetry'}</span>
          <span className="text-zinc-300">{activityEvents.length} events</span>
          {activeRunId ? (
            <span className="text-zinc-500">{activeRunId}</span>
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

  const tabs: Array<{ value: DockTab; label: string }> = [
    { value: 'activity', label: 'Live Activity' },
    { value: 'telemetry', label: 'Telemetry' },
  ];

  return (
    <section className="flex h-[220px] shrink-0 flex-col border-t border-zinc-800 bg-zinc-950/95">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5">
        <div className="flex items-center gap-1">
          {tabs.map((tab) => (
            <button
              key={tab.value}
              type="button"
              onClick={() => setDockTab(tab.value)}
              className={`rounded border px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider transition-colors ${
                dockTab === tab.value
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-transparent text-zinc-500 hover:text-zinc-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
          {activeRunId ? (
            <span className="ml-2 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400">
              {activeRunId}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {dockTab === 'activity' ? (
            <>
              <label className="flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                <input
                  type="checkbox"
                  checked={autoScroll}
                  onChange={(event) => setAutoScroll(event.target.checked)}
                  className="accent-emerald-500"
                />
                Auto-scroll
              </label>
              <label className="flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                <input
                  type="checkbox"
                  checked={filterSelectedScope}
                  onChange={(event) =>
                    setFilterSelectedScope(event.target.checked)
                  }
                  className="accent-sky-500"
                />
                Selected scope
              </label>
            </>
          ) : null}
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="rounded border border-zinc-700 px-2 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-100"
          >
            Collapse
          </button>
        </div>
      </div>

      {dockTab === 'telemetry' ? (
        <TelemetryPanel embedded />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto" ref={scrollRef}>
          {visibleEvents.length === 0 ? (
            <div className="px-3 py-4 font-mono text-[11px] text-zinc-600">
              Waiting for live <span className="text-zinc-400">telemetry:event</span>{' '}
              frames…
            </div>
          ) : (
            <div>
              {visibleEvents.map((event) => (
                <ActivityRow key={`${event.id}-${event.run_id}`} event={event} />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
