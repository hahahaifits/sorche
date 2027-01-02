import { useMemo, useState } from 'react';
import { useBoardStore } from '../store/board-store';

function parsePathList(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

function isValidScopeId(value: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

function isValidScopePath(value: string): boolean {
  if (value === '' || value.includes('\0')) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  return !value.split(/[\\/]/).some((segment) => segment === '..');
}

export function CreateScopeModal() {
  const open = useBoardStore((state) => state.createScopeOpen);
  const setOpen = useBoardStore((state) => state.setCreateScopeOpen);
  const createScope = useBoardStore((state) => state.createScope);
  const actionPending = useBoardStore((state) => state.actionPending);
  const scopesById = useBoardStore((state) => state.scopesById);
  const setSelectedScopeId = useBoardStore(
    (state) => state.setSelectedScopeId,
  );

  const [scopeId, setScopeId] = useState('');
  const [cluster, setCluster] = useState('');
  const [pathsRw, setPathsRw] = useState('');
  const [pathsRo, setPathsRo] = useState('');
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [exclusiveLock, setExclusiveLock] = useState(false);
  const [contractChange, setContractChange] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const existingScopes = useMemo(
    () =>
      Object.values(scopesById)
        .map((scope) => scope.scope_id)
        .sort((left, right) => left.localeCompare(right)),
    [scopesById],
  );

  if (!open) return null;

  const close = (): void => {
    setError(null);
    setOpen(false);
  };

  const reset = (): void => {
    setScopeId('');
    setCluster('');
    setPathsRw('');
    setPathsRo('');
    setDependsOn([]);
    setExclusiveLock(false);
    setContractChange(false);
    setError(null);
  };

  const submit = async (): Promise<void> => {
    const trimmedId = scopeId.trim();
    const rw = parsePathList(pathsRw);
    const ro = parsePathList(pathsRo);
    if (!isValidScopeId(trimmedId)) {
      setError(
        'Invalid scope_id: use letters, numbers, ".", "_", ":", "-" and no path separators or "..".',
      );
      return;
    }
    const badPath = [...rw, ...ro].find((path) => !isValidScopePath(path));
    if (badPath) {
      setError(`Invalid scope path: ${badPath}`);
      return;
    }
    setError(null);
    try {
      const result = await createScope({
        scope_id: trimmedId,
        ...(cluster.trim() !== '' ? { cluster: cluster.trim() } : {}),
        paths_rw: rw,
        ...(ro.length > 0 ? { paths_ro: ro } : {}),
        ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
        exclusive_lock: exclusiveLock,
        contract_change: contractChange,
      });
      setSelectedScopeId(result.scope.scope_id);
      reset();
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create scope');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Create scope"
    >
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-zinc-700 bg-zinc-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div>
            <div className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
              Board Mutation
            </div>
            <h2 className="mt-0.5 text-sm font-semibold text-zinc-100">
              Create Scope
            </h2>
          </div>
          <button
            type="button"
            onClick={close}
            className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-400 hover:text-zinc-100"
          >
            Close
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {error ? (
            <div
              role="alert"
              className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-[11px] text-rose-200"
            >
              {error}
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1">
              <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                scope_id *
              </span>
              <input
                value={scopeId}
                onChange={(event) => setScopeId(event.target.value)}
                placeholder="scope-auth-login"
                spellCheck={false}
                className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-2 font-mono text-[12px] text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500/60 focus:outline-none"
              />
            </label>
            <label className="grid gap-1">
              <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                cluster
              </span>
              <input
                value={cluster}
                onChange={(event) => setCluster(event.target.value)}
                placeholder="node-1 / auth"
                spellCheck={false}
                className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-2 font-mono text-[12px] text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500/60 focus:outline-none"
              />
            </label>
          </div>

          <label className="grid gap-1">
            <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              paths_rw * <span className="normal-case text-zinc-600">(one per line or comma-separated)</span>
            </span>
            <textarea
              value={pathsRw}
              onChange={(event) => setPathsRw(event.target.value)}
              rows={3}
              placeholder="src/auth/login.ts"
              spellCheck={false}
              className="resize-y rounded border border-zinc-700 bg-zinc-900 px-2.5 py-2 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500/60 focus:outline-none"
            />
          </label>

          <label className="grid gap-1">
            <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              paths_ro <span className="normal-case text-zinc-600">(one per line or comma-separated)</span>
            </span>
            <textarea
              value={pathsRo}
              onChange={(event) => setPathsRo(event.target.value)}
              rows={2}
              placeholder="tests/auth/login.test.ts"
              spellCheck={false}
              className="resize-y rounded border border-zinc-700 bg-zinc-900 px-2.5 py-2 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500/60 focus:outline-none"
            />
          </label>

          <div>
            <div className="mb-1 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              depends_on
            </div>
            {existingScopes.length === 0 ? (
              <div className="font-mono text-[10px] text-zinc-600">
                No other scopes available.
              </div>
            ) : (
              <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto rounded border border-zinc-800 bg-zinc-900/50 p-2">
                {existingScopes.map((id) => {
                  const selected = dependsOn.includes(id);
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() =>
                        setDependsOn((current) =>
                          current.includes(id)
                            ? current.filter((entry) => entry !== id)
                            : [...current, id],
                        )
                      }
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                        selected
                          ? 'border-sky-500/50 bg-sky-500/15 text-sky-200'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-600'
                      }`}
                    >
                      {selected ? '✓ ' : ''}
                      {id}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2 font-mono text-[11px] text-zinc-300">
              <input
                type="checkbox"
                checked={exclusiveLock}
                onChange={(event) => setExclusiveLock(event.target.checked)}
                className="accent-violet-500"
              />
              exclusive_lock
            </label>
            <label className="flex items-center gap-2 font-mono text-[11px] text-zinc-300">
              <input
                type="checkbox"
                checked={contractChange}
                onChange={(event) => setContractChange(event.target.checked)}
                className="accent-sky-500"
              />
              contract_change
            </label>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            type="button"
            onClick={close}
            className="rounded border border-zinc-700 px-3 py-1.5 text-[11px] text-zinc-400 hover:text-zinc-100"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={actionPending || scopeId.trim() === ''}
            onClick={() => {
              void submit();
            }}
            className="rounded border border-emerald-500/50 bg-emerald-500/15 px-3 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {actionPending ? 'Creating…' : 'Create Scope'}
          </button>
        </div>
      </div>
    </div>
  );
}
