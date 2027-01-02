import { useState } from 'react';
import { pickProjectFolder } from '../lib/desktop-bridge';
import { useBoardStore } from '../store/board-store';

function basename(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function WelcomeScreen() {
  const workspace = useBoardStore((state) => state.workspace);
  const workspaceBusy = useBoardStore((state) => state.workspaceBusy);
  const workspaceError = useBoardStore((state) => state.workspaceError);
  const health = useBoardStore((state) => state.health);
  const openWorkspace = useBoardStore((state) => state.openWorkspace);
  const [pathInput, setPathInput] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const busy = workspaceBusy;
  const recentProjects = workspace?.recentProjects ?? [];

  const openPath = async (target: string): Promise<void> => {
    const trimmed = target.trim();
    if (trimmed === '' || busy) return;
    setLocalError(null);
    try {
      await openWorkspace(trimmed);
    } catch {
      // workspaceError is populated by the store and rendered inline
    }
  };

  const pickAndOpen = async (): Promise<void> => {
    if (busy) return;
    setLocalError(null);
    try {
      const picked = await pickProjectFolder();
      if (picked) {
        await openPath(picked);
      } else {
        setLocalError(
          'Native folder picker is available in the Tauri desktop app; enter a directory path below.',
        );
      }
    } catch {
      setLocalError('Folder picker failed. Enter a directory path below.');
    }
  };

  const error = workspaceError ?? localError;

  return (
    <div className="relative flex min-h-screen w-screen items-center justify-center overflow-hidden bg-zinc-950 px-6 text-zinc-100">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(16,185,129,0.10),transparent_45%),radial-gradient(circle_at_bottom_right,rgba(56,189,248,0.08),transparent_40%)]" />
      <div className="relative z-10 w-full max-w-2xl">
        <div className="mb-8 flex items-end justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/10 font-mono text-sm font-bold text-emerald-300">
                SO
              </div>
              <div>
                <h1 className="text-xl font-semibold tracking-tight text-zinc-50">
                  SOrche Studio
                </h1>
                <p className="mt-0.5 font-mono text-[11px] text-zinc-500">
                  Interactive control plane for scoped engineering runs
                </p>
              </div>
            </div>
          </div>
          <span className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-[10px] text-zinc-400">
            v{health?.version ?? '0.19.0'}
          </span>
        </div>

        {error ? (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200"
          >
            <span className="font-mono text-[10px] uppercase tracking-wider text-rose-300">
              Open failed
            </span>
            <div className="mt-0.5 break-words font-mono text-[11px]">
              {error}
            </div>
          </div>
        ) : null}

        <section className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 shadow-2xl backdrop-blur">
          <div className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
            Workspace
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void pickAndOpen();
              }}
              className="rounded-md border border-emerald-500/50 bg-emerald-500/15 px-4 py-2 text-sm font-semibold text-emerald-200 transition-colors hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? 'Opening…' : 'Open Project Folder'}
            </button>
            <span className="font-mono text-[10px] text-zinc-600">
              Tauri folder picker on desktop
            </span>
          </div>

          <form
            className="mt-4 flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void openPath(pathInput);
            }}
          >
            <input
              value={pathInput}
              onChange={(event) => setPathInput(event.target.value)}
              placeholder="/absolute/path/to/project"
              spellCheck={false}
              className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-[12px] text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500/60 focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy || pathInput.trim() === ''}
              className="rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-[12px] font-medium text-zinc-200 transition-colors hover:border-zinc-500 hover:text-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Open
            </button>
          </form>

          <div className="mt-6">
            <div className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
              Recent Projects
            </div>
            {recentProjects.length === 0 ? (
              <div className="mt-2 rounded-md border border-dashed border-zinc-800 px-3 py-4 font-mono text-[11px] text-zinc-600">
                No recent projects yet. Open a folder above to get started.
              </div>
            ) : (
              <div className="mt-2 grid gap-1.5">
                {recentProjects.map((projectPath) => (
                  <button
                    key={projectPath}
                    type="button"
                    disabled={busy}
                    title={projectPath}
                    onClick={() => {
                      void openPath(projectPath);
                    }}
                    className="flex items-center justify-between gap-3 rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-left transition-colors hover:border-emerald-500/40 hover:bg-zinc-900 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-mono text-[12px] font-medium text-zinc-200">
                        {basename(projectPath)}
                      </span>
                      <span className="block truncate font-mono text-[10px] text-zinc-600">
                        {projectPath}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-emerald-400/80">
                      open →
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
