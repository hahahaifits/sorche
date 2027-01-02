import { useEffect, useMemo, useRef } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import {
  useBoardStore,
  type ScopeRecord,
  type ScopeStatus,
  type StatusFilter,
} from '../store/board-store';

const statusTheme: Record<
  ScopeStatus,
  { label: string; border: string; badge: string; dot: string }
> = {
  '=TODO': {
    label: '=TODO',
    border: 'border-zinc-600',
    badge: 'border-zinc-600/70 bg-zinc-800/90 text-zinc-300',
    dot: 'bg-zinc-400',
  },
  '=WAIT': {
    label: '=WAIT',
    border: 'border-indigo-500/70',
    badge: 'border-indigo-400/40 bg-indigo-500/15 text-indigo-300',
    dot: 'bg-indigo-400',
  },
  '=ACT': {
    label: '=ACT',
    border: 'border-amber-400/80',
    badge: 'border-amber-400/40 bg-amber-500/15 text-amber-300',
    dot: 'bg-amber-400',
  },
  '=DONE': {
    label: '=DONE',
    border: 'border-emerald-500/70',
    badge: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300',
    dot: 'bg-emerald-400',
  },
  '=BLK': {
    label: '=BLK',
    border: 'border-rose-500/80',
    badge: 'border-rose-400/40 bg-rose-500/15 text-rose-300',
    dot: 'bg-rose-400',
  },
};

const minimapColors: Record<ScopeStatus, string> = {
  '=TODO': '#71717a',
  '=WAIT': '#818cf8',
  '=ACT': '#fbbf24',
  '=DONE': '#34d399',
  '=BLK': '#fb7185',
};

type ScopeNodeData = {
  scope: ScopeRecord;
  highlighted: boolean;
  dimmed: boolean;
  hovered: boolean;
  [key: string]: unknown;
};

type ScopeFlowNode = Node<ScopeNodeData, 'scope'>;

function isStaleBase(scope: ScopeRecord): boolean {
  const extra = scope as unknown as { stale_base?: unknown };
  return (
    extra.stale_base === true ||
    scope.sub_reason === 'stale_base' ||
    scope.phase.includes('stale_base')
  );
}

function isQuarantine(scope: ScopeRecord): boolean {
  return (
    scope.phase.includes('quarantine') ||
    scope.sub_reason.includes('quarantine') ||
    (scope.status === '=BLK' &&
      (scope.sub_reason === 'stale_lease' ||
        scope.sub_reason === 'merge_conflict' ||
        scope.phase === 'quarantine'))
  );
}

function ScopeNode({ data, selected }: NodeProps<ScopeFlowNode>) {
  const scope = data.scope;
  const theme = statusTheme[scope.status];
  const stale = isStaleBase(scope);
  const quarantine = isQuarantine(scope);
  return (
    <div
      onMouseEnter={() => {
        useBoardStore.getState().setHoveredScopeId(scope.scope_id);
      }}
      onMouseLeave={() => {
        const store = useBoardStore.getState();
        if (store.hoveredScopeId === scope.scope_id) {
          store.setHoveredScopeId(null);
        }
      }}
      className={`w-[252px] rounded-lg border-2 bg-zinc-900/95 px-3 py-2.5 text-left shadow-xl transition-all duration-150 ${theme.border} ${
        selected ? 'ring-2 ring-sky-400/70' : ''
      } ${
        data.hovered
          ? 'ring-2 ring-cyan-400/60 shadow-cyan-950/40'
          : data.highlighted
            ? 'shadow-cyan-950/30'
            : ''
      } ${data.dimmed ? 'opacity-25' : 'opacity-100'}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!border-zinc-600 !bg-zinc-800"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="!border-zinc-600 !bg-zinc-800"
      />
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div
            className="truncate font-mono text-[12px] font-semibold text-zinc-100"
            title={scope.scope_id}
          >
            {scope.scope_id}
          </div>
          <div className="mt-0.5 flex items-center gap-2">
            <span className="max-w-[120px] truncate rounded border border-zinc-700/80 bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400">
              {scope.cluster || 'unclustered'}
            </span>
            <span className="font-mono text-[9px] text-zinc-500">
              RW {scope.paths_rw.length}
            </span>
          </div>
        </div>
        <span
          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${theme.badge}`}
        >
          {theme.label}
        </span>
      </div>

      {scope.status === '=ACT' && scope.phase !== '' ? (
        <div className="mt-2 flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
          <span className="truncate font-mono text-[10px] text-amber-300/90">
            {scope.phase}
          </span>
        </div>
      ) : null}

      {scope.status === '=BLK' && scope.sub_reason !== '' ? (
        <div className="mt-2 truncate rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
          {scope.sub_reason}
        </div>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-1">
        {stale ? (
          <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wide text-amber-300">
            STALE BASE
          </span>
        ) : null}
        {quarantine ? (
          <span className="rounded border border-rose-500/40 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wide text-rose-300">
            QUARANTINE
          </span>
        ) : null}
        {scope.exclusive_lock ? (
          <span
            className="rounded border border-violet-500/40 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wide text-violet-300"
            title="Exclusive lock held"
          >
            EXCL LOCK
          </span>
        ) : null}
        {scope.contract_change ? (
          <span className="rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wide text-sky-300">
            CONTRACT
          </span>
        ) : null}
        {scope.active_epoch > 0 ? (
          <span className="ml-auto font-mono text-[9px] text-zinc-500">
            ep {scope.active_epoch}
          </span>
        ) : null}
      </div>
    </div>
  );
}

type PipelineNodeData = {
  label: string;
  subtitle: string;
  count: number;
  borderClass: string;
  countClass: string;
  statusFilter: StatusFilter;
  [key: string]: unknown;
};

type PipelineFlowNode = Node<PipelineNodeData, 'pipeline'>;

function PipelineNode({ data }: NodeProps<PipelineFlowNode>) {
  return (
    <div
      className={`w-[204px] cursor-pointer rounded-lg border-2 bg-zinc-900/95 px-4 py-3 shadow-xl transition-colors hover:bg-zinc-900 ${data.borderClass}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!border-zinc-600 !bg-zinc-800"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="!border-zinc-600 !bg-zinc-800"
      />
      <div className="font-mono text-[11px] font-semibold uppercase tracking-wide text-zinc-200">
        {data.label}
      </div>
      <div className="mt-0.5 truncate text-[10px] text-zinc-500">
        {data.subtitle}
      </div>
      <div className="mt-2 flex items-baseline gap-1.5">
        <span
          className={`font-mono text-2xl font-bold tabular-nums ${data.countClass}`}
        >
          {data.count}
        </span>
        <span className="font-mono text-[10px] text-zinc-500">scopes</span>
      </div>
      <div className="mt-1 font-mono text-[9px] text-zinc-600">
        click to filter {data.statusFilter}
      </div>
    </div>
  );
}

const nodeTypes = {
  scope: ScopeNode,
  pipeline: PipelineNode,
};

function computeDepths(scopes: ScopeRecord[]): Map<string, number> {
  const byId = new Map(scopes.map((scope) => [scope.scope_id, scope]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (scopeId: string): number => {
    const cached = memo.get(scopeId);
    if (cached !== undefined) return cached;
    if (visiting.has(scopeId)) return 0;
    visiting.add(scopeId);
    const scope = byId.get(scopeId);
    let depth = 0;
    if (scope) {
      for (const dep of scope.depends_on) {
        if (byId.has(dep)) depth = Math.max(depth, depthOf(dep) + 1);
      }
    }
    visiting.delete(scopeId);
    memo.set(scopeId, depth);
    return depth;
  };
  for (const scope of scopes) depthOf(scope.scope_id);
  return memo;
}

function computeLineage(
  scopes: ScopeRecord[],
  hoveredScopeId: string | null,
): Set<string> | null {
  if (!hoveredScopeId) return null;
  const byId = new Map(scopes.map((scope) => [scope.scope_id, scope]));
  if (!byId.has(hoveredScopeId)) return null;
  const lineage = new Set<string>([hoveredScopeId]);
  const visitUp = (scopeId: string): void => {
    const scope = byId.get(scopeId);
    if (!scope) return;
    for (const dep of scope.depends_on) {
      if (!byId.has(dep) || lineage.has(dep)) continue;
      lineage.add(dep);
      visitUp(dep);
    }
  };
  const visitDown = (scopeId: string): void => {
    for (const scope of scopes) {
      if (!scope.depends_on.includes(scopeId) || lineage.has(scope.scope_id)) {
        continue;
      }
      lineage.add(scope.scope_id);
      visitDown(scope.scope_id);
    }
  };
  visitUp(hoveredScopeId);
  visitDown(hoveredScopeId);
  return lineage;
}

function buildScopeGraph(
  scopes: ScopeRecord[],
  selectedScopeId: string | null,
  hoveredScopeId: string | null,
): { nodes: Node[]; edges: Edge[] } {
  const byId = new Map(scopes.map((scope) => [scope.scope_id, scope]));
  const depths = computeDepths(scopes);
  const lineage = computeLineage(scopes, hoveredScopeId);
  const columns = new Map<number, ScopeRecord[]>();
  for (const scope of scopes) {
    const depth = depths.get(scope.scope_id) ?? 0;
    const list = columns.get(depth) ?? [];
    list.push(scope);
    columns.set(depth, list);
  }
  const nodes: Node[] = [];
  for (const [depth, column] of [...columns.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    column
      .sort((left, right) => left.scope_id.localeCompare(right.scope_id))
      .forEach((scope, rowIndex) => {
        const highlighted = lineage ? lineage.has(scope.scope_id) : false;
        nodes.push({
          id: scope.scope_id,
          type: 'scope',
          position: {
            x: 48 + depth * 312,
            y: 48 + rowIndex * 156,
          },
          data: {
            scope,
            highlighted,
            dimmed: lineage ? !highlighted : false,
            hovered: scope.scope_id === hoveredScopeId,
          },
          selected: scope.scope_id === selectedScopeId,
          draggable: false,
          connectable: false,
        });
      });
  }

  const edges: Edge[] = [];
  const edgeKeys = new Set<string>();
  for (const scope of scopes) {
    for (const dep of scope.depends_on) {
      if (!byId.has(dep)) continue;
      const key = `dep:${dep}->${scope.scope_id}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      const sourceScope = byId.get(dep);
      const active =
        sourceScope?.status === '=ACT' || scope.status === '=ACT';
      const highlighted = lineage
        ? lineage.has(dep) && lineage.has(scope.scope_id)
        : false;
      const dimmed = lineage ? !highlighted : false;
      const color = highlighted
        ? '#22d3ee'
        : active
          ? '#fbbf24'
          : '#52525b';
      edges.push({
        id: key,
        source: dep,
        target: scope.scope_id,
        animated: active,
        style: {
          stroke: color,
          strokeWidth: highlighted || active ? 2 : 1,
          opacity: dimmed ? 0.16 : 1,
          ...(active
            ? { strokeDasharray: undefined }
            : { strokeDasharray: '5 5' }),
        },
        markerEnd: { type: MarkerType.ArrowClosed, color },
      });
    }
    for (const blocker of scope.blocked_by) {
      if (!byId.has(blocker)) continue;
      const key = `block:${blocker}->${scope.scope_id}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      const highlighted = lineage
        ? lineage.has(blocker) && lineage.has(scope.scope_id)
        : false;
      const dimmed = lineage ? !highlighted : false;
      edges.push({
        id: key,
        source: blocker,
        target: scope.scope_id,
        animated: true,
        style: {
          stroke: highlighted ? '#22d3ee' : '#fb7185',
          strokeDasharray: '4 4',
          opacity: dimmed ? 0.16 : 1,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: highlighted ? '#22d3ee' : '#fb7185',
        },
      });
    }
  }
  return { nodes, edges };
}

function buildPipelineGraph(
  scopes: ScopeRecord[],
): { nodes: Node[]; edges: Edge[] } {
  const counts: Record<ScopeStatus, number> = {
    '=TODO': 0,
    '=WAIT': 0,
    '=ACT': 0,
    '=DONE': 0,
    '=BLK': 0,
  };
  for (const scope of scopes) {
    if (scope.status in counts) counts[scope.status] += 1;
  }

  const stages: Array<{
    label: string;
    subtitle: string;
    count: number;
    borderClass: string;
    countClass: string;
    statusFilter: StatusFilter;
  }> = [
    {
      label: 'Preflight',
      subtitle: 'governance / policy checks',
      count: scopes.length,
      borderClass: 'border-sky-500/60',
      countClass: 'text-sky-300',
      statusFilter: 'ALL',
    },
    {
      label: 'Scheduler',
      subtitle: 'ready =TODO',
      count: counts['=TODO'],
      borderClass: 'border-violet-500/60',
      countClass: 'text-violet-300',
      statusFilter: '=TODO',
    },
    {
      label: 'Worker Lane (bwrap)',
      subtitle: 'active =ACT isolated',
      count: counts['=ACT'],
      borderClass: 'border-amber-400/70',
      countClass: 'text-amber-300',
      statusFilter: '=ACT',
    },
    {
      label: 'Host Gate',
      subtitle: 'waiting / gated =WAIT',
      count: counts['=WAIT'],
      borderClass: 'border-indigo-500/60',
      countClass: 'text-indigo-300',
      statusFilter: '=WAIT',
    },
    {
      label: 'Merge Queue (_integration)',
      subtitle: 'blocked / quarantine =BLK',
      count: counts['=BLK'],
      borderClass: 'border-rose-500/60',
      countClass: 'text-rose-300',
      statusFilter: '=BLK',
    },
    {
      label: '=DONE',
      subtitle: 'merged',
      count: counts['=DONE'],
      borderClass: 'border-emerald-500/60',
      countClass: 'text-emerald-300',
      statusFilter: '=DONE',
    },
  ];

  const nodes: Node[] = stages.map((stage, index) => ({
    id: `pipeline-${index}`,
    type: 'pipeline',
    position: { x: 48 + index * 252, y: 120 },
    data: { ...stage },
    draggable: false,
    connectable: false,
  }));
  const edges: Edge[] = [];
  for (let index = 0; index < stages.length - 1; index += 1) {
    const source = stages[index];
    const active = (source?.count ?? 0) > 0;
    edges.push({
      id: `pipeline-edge-${index}`,
      source: `pipeline-${index}`,
      target: `pipeline-${index + 1}`,
      animated: active,
      style: {
        stroke: active ? '#a1a1aa' : '#3f3f46',
        strokeDasharray: active ? undefined : '4 4',
      },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: active ? '#a1a1aa' : '#3f3f46',
      },
    });
  }
  return { nodes, edges };
}

export function ScopeCanvas() {
  const scopesById = useBoardStore((state) => state.scopesById);
  const viewMode = useBoardStore((state) => state.viewMode);
  const selectedScopeId = useBoardStore((state) => state.selectedScopeId);
  const setSelectedScopeId = useBoardStore(
    (state) => state.setSelectedScopeId,
  );
  const hoveredScopeId = useBoardStore((state) => state.hoveredScopeId);
  const setHoveredScopeId = useBoardStore((state) => state.setHoveredScopeId);
  const setViewMode = useBoardStore((state) => state.setViewMode);
  const setStatusFilter = useBoardStore((state) => state.setStatusFilter);
  const setCreateScopeOpen = useBoardStore(
    (state) => state.setCreateScopeOpen,
  );
  const flowRef = useRef<{
    fitView: (options?: Record<string, unknown>) => void;
  } | null>(null);

  const scopes = useMemo(
    () =>
      Object.values(scopesById).sort((left, right) =>
        left.scope_id.localeCompare(right.scope_id),
      ),
    [scopesById],
  );

  const graph = useMemo(() => {
    if (viewMode === 'pipeline') return buildPipelineGraph(scopes);
    return buildScopeGraph(scopes, selectedScopeId, hoveredScopeId);
  }, [scopes, viewMode, selectedScopeId, hoveredScopeId]);

  useEffect(() => {
    if (viewMode !== 'scopes' || !selectedScopeId) return;
    const instance = flowRef.current;
    if (!instance) return;
    const timer = setTimeout(() => {
      try {
        instance.fitView({
          nodes: [{ id: selectedScopeId }],
          padding: 0.6,
          duration: 350,
          maxZoom: 1.25,
        });
      } catch {
        // node may not be mounted yet
      }
    }, 30);
    return () => clearTimeout(timer);
  }, [selectedScopeId, viewMode, scopes.length]);

  const handleNodeClick = (
    _event: ReactMouseEvent,
    node: Node,
  ): void => {
    if (viewMode === 'pipeline') {
      const data = node.data as PipelineNodeData | undefined;
      setViewMode('scopes');
      if (data?.statusFilter) setStatusFilter(data.statusFilter);
      return;
    }
    setSelectedScopeId(node.id);
  };

  return (
    <div className="relative h-full w-full">
      <ReactFlow
        key={viewMode}
        nodes={graph.nodes}
        edges={graph.edges}
        nodeTypes={nodeTypes}
        onNodeClick={handleNodeClick}
        onNodeMouseEnter={(_event, node) => {
          if (viewMode === 'scopes') setHoveredScopeId(node.id);
        }}
        onNodeMouseLeave={(_event, node) => {
          if (
            viewMode === 'scopes' &&
            useBoardStore.getState().hoveredScopeId === node.id
          ) {
            setHoveredScopeId(null);
          }
        }}
        onInit={(instance) => {
          flowRef.current = {
            fitView: (options) => {
              instance.fitView(options as never);
            },
          };
        }}
        fitView
        fitViewOptions={{ padding: 0.22 }}
        minZoom={0.25}
        maxZoom={1.8}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        className="bg-zinc-950"
      >
        <Background gap={24} size={1} color="#27272a" />
        <Controls
          showInteractive={false}
          className="!border-zinc-800 !bg-zinc-900 !shadow-xl"
        />
        <MiniMap
          pannable
          zoomable
          maskColor="rgba(9, 9, 11, 0.72)"
          nodeColor={(node) => {
            if (node.type === 'scope') {
              const data = node.data as ScopeNodeData | undefined;
              return data?.scope
                ? minimapColors[data.scope.status]
                : '#71717a';
            }
            return '#52525b';
          }}
          nodeStrokeColor="#27272a"
          className="!border !border-zinc-800 !bg-zinc-900"
        />
      </ReactFlow>

      {viewMode === 'scopes' && scopes.length === 0 ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="pointer-events-auto rounded-lg border border-dashed border-zinc-700 bg-zinc-900/90 px-5 py-4 text-center shadow-xl">
            <div className="font-mono text-xs uppercase tracking-widest text-zinc-400">
              No scopes on the board
            </div>
            <div className="mt-1 text-[11px] text-zinc-600">
              Create the first scope or wait for{' '}
              <span className="font-mono">board:event</span>.
            </div>
            <button
              type="button"
              onClick={() => setCreateScopeOpen(true)}
              className="mt-3 rounded border border-emerald-500/50 bg-emerald-500/15 px-3 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25"
            >
              + Create First Scope
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
