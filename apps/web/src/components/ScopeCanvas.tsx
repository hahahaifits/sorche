import { useMemo } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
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

type ScopeNodeData = {
  scope: ScopeRecord;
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

function ScopeNode({ data, selected }: NodeProps<ScopeFlowNode>) {
  const scope = data.scope;
  const theme = statusTheme[scope.status];
  const stale = isStaleBase(scope);
  return (
    <div
      className={`w-[244px] rounded-lg border-2 bg-zinc-900/95 px-3 py-2.5 text-left shadow-xl transition-shadow ${theme.border} ${
        selected ? 'ring-2 ring-sky-400/70' : ''
      }`}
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
          <div className="mt-0.5 truncate text-[10px] text-zinc-500">
            {scope.cluster || 'unclustered'}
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
  [key: string]: unknown;
};

type PipelineFlowNode = Node<PipelineNodeData, 'pipeline'>;

function PipelineNode({ data }: NodeProps<PipelineFlowNode>) {
  return (
    <div
      className={`w-[204px] rounded-lg border-2 bg-zinc-900/95 px-4 py-3 shadow-xl ${data.borderClass}`}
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

function buildScopeGraph(
  scopes: ScopeRecord[],
  selectedScopeId: string | null,
): { nodes: Node[]; edges: Edge[] } {
  const byId = new Map(scopes.map((scope) => [scope.scope_id, scope]));
  const depths = computeDepths(scopes);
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
        nodes.push({
          id: scope.scope_id,
          type: 'scope',
          position: {
            x: 48 + depth * 304,
            y: 48 + rowIndex * 146,
          },
          data: { scope },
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
      edges.push({
        id: key,
        source: dep,
        target: scope.scope_id,
        style: { stroke: '#52525b', strokeDasharray: '5 5' },
        markerEnd: { type: MarkerType.ArrowClosed, color: '#52525b' },
      });
    }
    for (const blocker of scope.blocked_by) {
      if (!byId.has(blocker)) continue;
      const key = `block:${blocker}->${scope.scope_id}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edges.push({
        id: key,
        source: blocker,
        target: scope.scope_id,
        animated: true,
        style: { stroke: '#fb7185', strokeDasharray: '4 4' },
        markerEnd: { type: MarkerType.ArrowClosed, color: '#fb7185' },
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
  }> = [
    {
      label: 'Preflight',
      subtitle: 'governance / policy checks',
      count: scopes.length,
      borderClass: 'border-sky-500/60',
      countClass: 'text-sky-300',
    },
    {
      label: 'Scheduler',
      subtitle: 'ready =TODO',
      count: counts['=TODO'],
      borderClass: 'border-violet-500/60',
      countClass: 'text-violet-300',
    },
    {
      label: 'Worker Lane (bwrap)',
      subtitle: 'active =ACT isolated',
      count: counts['=ACT'],
      borderClass: 'border-amber-400/70',
      countClass: 'text-amber-300',
    },
    {
      label: 'Host Gate',
      subtitle: 'waiting / gated =WAIT',
      count: counts['=WAIT'],
      borderClass: 'border-indigo-500/60',
      countClass: 'text-indigo-300',
    },
    {
      label: 'Merge Queue (_integration)',
      subtitle: 'blocked / quarantine =BLK',
      count: counts['=BLK'],
      borderClass: 'border-rose-500/60',
      countClass: 'text-rose-300',
    },
    {
      label: '=DONE',
      subtitle: 'merged',
      count: counts['=DONE'],
      borderClass: 'border-emerald-500/60',
      countClass: 'text-emerald-300',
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

  const scopes = useMemo(
    () =>
      Object.values(scopesById).sort((left, right) =>
        left.scope_id.localeCompare(right.scope_id),
      ),
    [scopesById],
  );

  const graph = useMemo(() => {
    if (viewMode === 'pipeline') return buildPipelineGraph(scopes);
    return buildScopeGraph(scopes, selectedScopeId);
  }, [scopes, viewMode, selectedScopeId]);

  const handleNodeClick = (
    _event: ReactMouseEvent,
    node: Node,
  ): void => {
    if (viewMode !== 'scopes') return;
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
      </ReactFlow>

      {viewMode === 'scopes' && scopes.length === 0 ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="rounded-lg border border-dashed border-zinc-800 bg-zinc-900/70 px-5 py-4 text-center">
            <div className="font-mono text-xs uppercase tracking-widest text-zinc-400">
              No scopes on the board
            </div>
            <div className="mt-1 text-[11px] text-zinc-600">
              Waiting for <span className="font-mono">board:event</span> stream
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
