/**
 * Minimal Tauri v2 desktop bridge.
 *
 * Keeps the web bundle dependency-free: Tauri's injected
 * `window.__TAURI_INTERNALS__.invoke` is used directly when present, and the
 * browser/dev fallback resolves an empty origin (same-origin / Vite proxy).
 */

interface TauriInvoke {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

interface WindowWithTauri {
  __TAURI_INTERNALS__?: TauriInvoke;
}

function getDesktopWindow(): WindowWithTauri | undefined {
  const candidate = (globalThis as { window?: unknown }).window;
  if (!candidate || typeof candidate !== 'object') return undefined;
  return candidate as WindowWithTauri;
}

function invokeCommand(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<unknown> | null {
  const invoke = getDesktopWindow()?.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return null;
  return invoke(cmd, args);
}

export function isTauriDesktop(): boolean {
  return typeof getDesktopWindow()?.__TAURI_INTERNALS__?.invoke === 'function';
}

let backendOrigin = '';
let pendingOrigin: Promise<string> | null = null;

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

export function getBackendOriginSync(): string {
  return backendOrigin;
}

export function setBackendOrigin(origin: string): void {
  backendOrigin = normalizeOrigin(origin);
}

export async function resolveBackendOrigin(): Promise<string> {
  if (!isTauriDesktop()) {
    backendOrigin = '';
    return '';
  }
  if (backendOrigin !== '') return backendOrigin;
  if (pendingOrigin) return pendingOrigin;
  pendingOrigin = (async () => {
    try {
      const result = await invokeCommand('get_backend_url');
      if (typeof result === 'string' && result.trim() !== '') {
        setBackendOrigin(result);
      }
    } catch {
      // Leave origin empty so fetches fail cleanly and can be retried.
    } finally {
      pendingOrigin = null;
    }
    return backendOrigin;
  })();
  return pendingOrigin;
}

export async function pickProjectFolder(): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  try {
    const result = await invokeCommand('pick_project_folder');
    if (typeof result === 'string' && result.trim() !== '') {
      return result;
    }
    return null;
  } catch {
    return null;
  }
}
