import {
  useBoardStore,
  type ScopeStatus,
  type StatusFilter,
} from '../store/board-store';

const statusFilters: Array<{
  value: StatusFilter;
  label: string;
  dot: string;
  active: string;
}> = [
  {
    value: 'ALL',
    label: 'ALL',
    dot: 'bg-zinc-400',
    active: 'border-zinc-500 bg-zinc-700/70 text-zinc-100',
  },
  {
    value: '=TODO',
    label: '=TODO',
    dot: 'bg-zinc-400',
    active: 'border-zinc-500 bg-zinc-700/70 text-zinc-100',
  },
  {
    value: '=WAIT',
    label: '=WAIT',
    dot: 'bg-indigo-400',
    active: 'border-indigo-400/60 bg-indigo-500/20 text-indigo-200',
  },
  {
    value: '=ACT',
    label: '=ACT',
    dot: 'bg-amber-400',
    active: 'border-amber-400/60 bg-amber-500/20 text-amber-200',
  },
  {
    value: '=BLK',
    label: '=BLK',
    dot: 'bg-rose-400',
    active: 'border-rose-400/60 bg-rose-500/20 text-rose-200',
  },
  {
    value: '=DONE',
    label: '=DONE',
    dot: 'bg-emerald-400',
    active: 'border-emerald-400/60 bg-emerald-500/20 text-emerald-200',
  },
];

const statusTone: Record<ScopeStatus, string> = {
  '=TODO': 'border-zinc-600/70 bg-zinc-800 text-zinc-300',
  '=WAIT': 'border-indigo-400/40 bg-indigo-500/15 text-indigo-300',
  '=ACT': 'border-amber-400/40 bg-amber-500/15 text-amber-300',
  '=DONE': 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300',
  '=BLK': 'border-rose-400/40 bg-rose-500/15 text-rose-300',
};

export function ScopeSidebar() {
  const sidebarOpen = useBoardStore((state) => state.sidebarOpen);
  const toggleSidebar = useBoardStore((state) => state.toggleSidebar);
  const searchQuery = useBoardStore((state) => state.searchQuery);
  const setSearchQuery = useBoardStore((state) => state.setSearchQuery);
  const statusFilter = useBoardStore((state) => state.statusFilter);
  const setStatusFilter = useBoardStore((state) => state.setStatusFilter);
  const scopesById = useBoardStore((state) => state.scopesById);
  const selectedScopeId = useBoardStore((state) => state.selectedScopeId);
  const setSelectedScopeId = useBoardStore(
    (state) => state.setSelectedScopeId,
  );
  const hoveredScopeId = useBoardStore((state) => state.hoveredScopeId);
  const setHoveredScopeId = useBoardStore((state) => state.setHoveredScopeId);

  const scopes = Object.values(scopesById).sort((left, right) =>
    left.scope_id.localeCompare(right.scope_id),
  );
  const query = searchQuery.trim().toLowerCase();
  const filtered = scopes.filter((scope) => {
    if (statusFilter !== 'ALL' && scope.status !== statusFilter) return false;
    if (query === '') return true;
    return (
      scope.scope_id.toLowerCase().includes(query) ||
      scope.cluster.toLowerCase().includes(query) ||
      scope.phase.toLowerCase().includes(query) ||
      scope.sub_reason.toLowerCase().includes(query) ||
      scope.paths_rw.some((path) => path.toLowerCase().includes(query))
    );
  });

  const counts: Record<StatusFilter, number> = {
    ALL: scopes.length,
    '=TODO': 0,
    '=WAIT': 0,
    '=ACT': 0,
    '=BLK': 0,
    '=DONE': 0,
  };
  for (const scope of scopes) counts[scope.status] += 1;

  if (!sidebarOpen) {
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center border-r border-zinc-800 bg-zinc-950/95 py-2">
        <button
          type="button"
          onClick={toggleSidebar}
          title="Expand scope sidebar"
          className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-1 font-mono text-[10px] text-zinc-400 hover:text-zinc-100"
        >
          »
        </button>
      </aside>
    );
  }

  return (
    <aside className="flex w-[260px] shrink-0 flex-col border-r border-zinc-800 bg-zinc-950/95">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2">
        <span className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
          Scopes
        </span>
        <button
          type="button"
          onClick={toggleSidebar}
          title="Collapse scope sidebar"
          className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 hover:text-zinc-100"
        >
          «
        </button>
      </div>

      <div className="border-b border-zinc-800/80 p-2">
        <input
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder="Search scopes…"
          spellCheck={false}
          className="w-full rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-sky-500/50 focus:outline-none"
        />
        <div className="mt-2 flex flex-wrap gap-1">
          {statusFilters.map((filter) => {
            const active = statusFilter === filter.value;
            return (
              <button
                key={filter.value}
                type="button"
                onClick={() => setStatusFilter(filter.value)}
                className={`flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] transition-colors ${
                  active
                    ? filter.active
                    : 'border-zinc-800 bg-zinc-900/60 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300'
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${filter.dot}`} />
                {filter.label}
                <span className="tabular-nums opacity-70">
                  {counts[filter.value]}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {filtered.length === 0 ? (
          <div className="px-2 py-4 font-mono text-[10px] leading-relaxed text-zinc-600">
            {scopes.length === 0
              ? 'No scopes on this board yet.'
              : 'No scopes match the current filter.'}
          </div>
        ) : (
          <div className="grid gap-1">
            {filtered.map((scope) => {
              const selected = selectedScopeId === scope.scope_id;
              const hovered = hoveredScopeId === scope.scope_id;
              return (
                <button
                  key={scope.scope_id}
                  type="button"
                  onClick={() => setSelectedScopeId(scope.scope_id)}
                  onMouseEnter={() => setHoveredScopeId(scope.scope_id)}
                  onMouseLeave={() => setHoveredScopeId(null)}
                  className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                    selected
                      ? 'border-sky-500/60 bg-sky-500/10'
                      : hovered
                        ? 'border-zinc-600 bg-zinc-900'
                        : 'border-transparent hover:border-zinc-800 hover:bg-zinc-900/70'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] font-medium text-zinc-100">
                      {scope.scope_id}
                    </span>
                    <span
                      className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[8px] font-semibold ${statusTone[scope.status]}`}
                    >
                      {scope.status}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 font-mono text-[9px] text-zinc-500">
                    <span className="truncate">
                      {scope.cluster || 'unclustered'}
                    </span>
                    {scope.sub_reason ? (
                      <span className="truncate text-rose-400/80">
                        {scope.sub_reason}
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
