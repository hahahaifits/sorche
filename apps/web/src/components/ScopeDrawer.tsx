import { useEffect, useState, type ReactNode } from 'react';
import {
  useBoardStore,
  type ScopeAction,
} from '../store/board-store';

const blockedActionButtons: Array<{
  action: ScopeAction;
  label: string;
  tone: string;
}> = [
  {
    action: 'unblock',
    label: 'Approve & Unblock',
    tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20',
  },
  {
    action: 'discard_quarantine',
    label: 'Discard Quarantine & Requeue',
    tone: 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20',
  },
  {
    action: 'reroute_planner',
    label: 'Re-route to Planner',
    tone: 'border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20',
  },
];

const subReasonHints: Record<string, string> = {
  deadlock_detected:
    'Dependency cycle detected in blocked_by. Unblock after resolving, or re-route the scope to Planner.',
  merge_conflict:
    'Merge conflict during integration. Discard quarantine to requeue the scope for a fresh lane.',
  stale_lease:
    'Lease expired while the worktree was dirty. Quarantine patch was preserved; discard quarantine to requeue.',
  budget_breach:
    'Run budget exceeded. Pause the run or re-route the scope before continuing.',
  human_queue:
    'Waiting on a human approval queue. Approve & unblock when reviewed.',
};

function ChipList({
  items,
  onSelect,
}: {
  items: string[];
  onSelect?: (item: string) => void;
}) {
  if (items.length === 0) {
    return <span className="font-mono text-[11px] text-zinc-600">—</span>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((item) =>
        onSelect ? (
          <button
            key={item}
            type="button"
            onClick={() => onSelect(item)}
            title={`Jump to ${item}`}
            className="max-w-full truncate rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-200 transition-colors hover:border-sky-400/60 hover:bg-sky-500/20"
          >
            {item}
          </button>
        ) : (
          <span
            key={item}
            className="max-w-full truncate rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
            title={item}
          >
            {item}
          </span>
        ),
      )}
    </div>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[110px_1fr] items-start gap-2 border-b border-zinc-800/70 py-2 last:border-b-0">
      <div className="pt-0.5 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
        {label}
      </div>
      <div className="min-w-0 text-[11px] text-zinc-200">{children}</div>
    </div>
  );
}

function formatActivityTime(value: string): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleTimeString('en-GB', { hour12: false });
}

export function ScopeDrawer() {
  const selectedScopeId = useBoardStore((state) => state.selectedScopeId);
  const scopesById = useBoardStore((state) => state.scopesById);
  const scope = useBoardStore((state) =>
    state.selectedScopeId ? state.scopesById[state.selectedScopeId] : undefined,
  );
  const activityEvents = useBoardStore((state) => state.activityEvents);
  const actionPending = useBoardStore((state) => state.actionPending);
  const lastError = useBoardStore((state) => state.lastError);
  const dispatchScopeAction = useBoardStore(
    (state) => state.dispatchScopeAction,
  );
  const deleteScope = useBoardStore((state) => state.deleteScope);
  const setSelectedScopeId = useBoardStore(
    (state) => state.setSelectedScopeId,
  );
  const clearLastError = useBoardStore((state) => state.clearLastError);
  const [deleteArmed, setDeleteArmed] = useState(false);

  useEffect(() => {
    setDeleteArmed(false);
  }, [selectedScopeId]);

  if (!selectedScopeId) return null;

  const close = (): void => {
    setDeleteArmed(false);
    setSelectedScopeId(null);
    clearLastError();
  };

  if (!scope) {
    return (
      <aside className="fixed right-0 top-0 z-40 flex h-full w-[400px] flex-col border-l border-zinc-800 bg-zinc-950/95 shadow-2xl backdrop-blur">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <span className="font-mono text-xs text-zinc-300">
            {selectedScopeId}
          </span>
          <button
            type="button"
            onClick={close}
            className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-400 hover:text-zinc-100"
          >
            Close
          </button>
        </div>
        <div className="p-4 text-xs text-zinc-500">
          Scope is no longer present in the board projection.
        </div>
      </aside>
    );
  }

  const hint = subReasonHints[scope.sub_reason];
  const scopedActivity = activityEvents
    .filter((event) => event.scope_id === scope.scope_id)
    .slice(-8)
    .reverse();
  const deleteDisabled = scope.status === '=ACT' || actionPending;

  return (
    <aside className="fixed right-0 top-0 z-40 flex h-full w-[400px] flex-col border-l border-zinc-800 bg-zinc-950/95 shadow-2xl backdrop-blur">
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3">
        <div className="min-w-0">
          <div className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
            Scope Inspector
          </div>
          <div className="mt-0.5 truncate font-mono text-sm font-semibold text-zinc-100">
            {scope.scope_id}
          </div>
        </div>
        <button
          type="button"
          onClick={close}
          aria-label="Close scope drawer"
          className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-400 hover:border-zinc-500 hover:text-zinc-100"
        >
          Close
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {scope.status === '=BLK' ? (
          <div className="mb-3 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3">
            <div className="flex items-center gap-2">
              <span className="rounded border border-rose-400/40 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-rose-300">
                =BLK
              </span>
              <span className="font-mono text-[11px] font-semibold text-rose-200">
                {scope.sub_reason || 'blocked'}
              </span>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-rose-200/80">
              {hint ??
                'Scope is blocked. Review the sub-reason and quarantine state before unblocking.'}
            </p>
          </div>
        ) : null}

        <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-3">
          <Field label="scope_id">
            <span className="font-mono">{scope.scope_id}</span>
          </Field>
          <Field label="cluster">
            <span className="font-mono">{scope.cluster || '—'}</span>
          </Field>
          <Field label="status">
            <span className="font-mono font-semibold">{scope.status}</span>
          </Field>
          <Field label="phase">
            <span className="font-mono">{scope.phase || '—'}</span>
          </Field>
          <Field label="sub_reason">
            <span className="font-mono">{scope.sub_reason || '—'}</span>
          </Field>
          <Field label="active_epoch">
            <span className="font-mono">{scope.active_epoch}</span>
          </Field>
          <Field label="rebase_attempts">
            <span className="font-mono">{scope.rebase_attempts}</span>
          </Field>
          <Field label="paths_rw">
            <ChipList items={scope.paths_rw} />
          </Field>
          <Field label="paths_ro">
            <ChipList items={scope.paths_ro} />
          </Field>
          <Field label="depends_on">
            <ChipList
              items={scope.depends_on}
              onSelect={(scopeId) => {
                if (scopesById[scopeId]) setSelectedScopeId(scopeId);
              }}
            />
          </Field>
          <Field label="blocked_by">
            <ChipList
              items={scope.blocked_by}
              onSelect={(scopeId) => {
                if (scopesById[scopeId]) setSelectedScopeId(scopeId);
              }}
            />
          </Field>
        </div>

        {lastError ? (
          <div
            role="alert"
            className="mt-3 flex items-start justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200"
          >
            <span className="break-words font-mono">{lastError}</span>
            <button
              type="button"
              onClick={clearLastError}
              className="shrink-0 text-rose-300 hover:text-rose-100"
              aria-label="Dismiss error"
            >
              ×
            </button>
          </div>
        ) : null}

        {scope.status === '=BLK' ? (
          <>
            <div className="mt-4 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
              Quarantine Controls
            </div>
            <div className="mt-2 grid grid-cols-1 gap-2">
              {blockedActionButtons.map((button) => (
                <button
                  key={button.action}
                  type="button"
                  disabled={actionPending}
                  onClick={() => {
                    void dispatchScopeAction(scope.scope_id, button.action).catch(
                      () => {},
                    );
                  }}
                  className={`rounded-md border px-3 py-2 text-left text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${button.tone}`}
                >
                  {actionPending ? 'Working…' : button.label}
                </button>
              ))}
            </div>
          </>
        ) : null}

        <div className="mt-4 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
          Recent Scoped Activity
        </div>
        <div className="mt-2 rounded-lg border border-zinc-800 bg-zinc-900/50">
          {scopedActivity.length === 0 ? (
            <div className="px-3 py-2 font-mono text-[10px] text-zinc-600">
              No telemetry events for this scope yet.
            </div>
          ) : (
            <div className="divide-y divide-zinc-800/70">
              {scopedActivity.map((event) => (
                <div
                  key={`${event.id}-${event.run_id}`}
                  className="grid grid-cols-[64px_72px_1fr] gap-2 px-3 py-1.5 font-mono text-[10px]"
                >
                  <span className="text-zinc-600">
                    {formatActivityTime(event.created_at)}
                  </span>
                  <span className="truncate text-zinc-400">
                    {event.event_type}
                  </span>
                  <span className="truncate text-zinc-300" title={event.node_id ?? ''}>
                    {typeof event.payload.status === 'string'
                      ? event.payload.status
                      : typeof event.payload.phase === 'string'
                        ? event.payload.phase
                        : typeof event.payload.command === 'string'
                          ? event.payload.command
                          : event.node_id ?? '—'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="mt-4 font-mono text-[10px] uppercase tracking-widest text-rose-400/80">
          Danger Zone
        </div>
        {scope.status === '=ACT' ? (
          <div className="mt-1 font-mono text-[10px] text-zinc-500">
            Active scopes cannot be deleted. Abort or finish the active lane
            first.
          </div>
        ) : null}
        <button
          type="button"
          disabled={deleteDisabled}
          onClick={() => {
            if (!deleteArmed) {
              setDeleteArmed(true);
              return;
            }
            setDeleteArmed(false);
            void deleteScope(scope.scope_id).catch(() => {});
          }}
          className={`mt-2 w-full rounded-md border px-3 py-2 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
            deleteArmed
              ? 'border-rose-500/60 bg-rose-500/20 text-rose-100 hover:bg-rose-500/30'
              : 'border-rose-500/30 bg-rose-500/5 text-rose-300 hover:bg-rose-500/10'
          }`}
        >
          {deleteArmed ? 'Confirm Delete Scope' : 'Delete Scope'}
        </button>
      </div>
    </aside>
  );
}
