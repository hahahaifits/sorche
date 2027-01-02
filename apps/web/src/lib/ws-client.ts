/**
 * WebSocket client for `WS /ws/board`.
 *
 * Forwards `board:hello` and `board:event` frames into the Zustand board store
 * and reconnects with capped exponential backoff. `close()` stops reconnecting
 * and closes the active socket cleanly.
 */

import { useBoardStore, type BoardEvent } from '../store/board-store';
import { getBackendOriginSync } from './desktop-bridge';

export interface BoardSocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export type BoardSocketFactory = (url: string) => BoardSocketLike;

export interface BoardWsClientOptions {
  url?: string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  webSocketFactory?: BoardSocketFactory;
}

export interface BoardWsClient {
  readonly url: string;
  close(): void;
}

function defaultWebSocketFactory(url: string): BoardSocketLike {
  const ctor = (
    globalThis as unknown as {
      WebSocket?: new (url: string) => BoardSocketLike;
    }
  ).WebSocket;
  if (!ctor) throw new Error('WebSocket is not available in this runtime');
  return new ctor(url);
}

function toWsOrigin(origin: string): string {
  try {
    const parsed = new URL(origin);
    const protocol =
      parsed.protocol === 'https:'
        ? 'wss:'
        : parsed.protocol === 'http:'
          ? 'ws:'
          : parsed.protocol;
    return `${protocol}//${parsed.host}`;
  } catch {
    return origin
      .replace(/^https:/i, 'wss:')
      .replace(/^http:/i, 'ws:')
      .replace(/\/+$/, '');
  }
}

export function defaultBoardWsUrl(): string {
  const backendOrigin = getBackendOriginSync();
  if (backendOrigin !== '') {
    return `${toWsOrigin(backendOrigin)}/ws/board`;
  }
  const location = (
    globalThis as unknown as {
      location?: { protocol?: string; host?: string };
    }
  ).location;
  if (location && typeof location.host === 'string' && location.host !== '') {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${location.host}/ws/board`;
  }
  return 'ws://127.0.0.1:4310/ws/board';
}

export function createBoardWsClient(
  options: BoardWsClientOptions = {},
): BoardWsClient {
  const url = options.url ?? defaultBoardWsUrl();
  const baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 500);
  const maxBackoffMs = Math.max(baseBackoffMs, options.maxBackoffMs ?? 15_000);
  const factory = options.webSocketFactory ?? defaultWebSocketFactory;

  let socket: BoardSocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectScheduled = false;
  let attempt = 0;
  let closed = false;
  let frameChain: Promise<void> = Promise.resolve();

  const scheduleReconnect = (): void => {
    if (closed || reconnectScheduled) return;
    reconnectScheduled = true;
    const exponent = Math.min(attempt, 12);
    const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** exponent);
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const handleFrame = async (rawData: unknown): Promise<void> => {
    if (typeof rawData !== 'string') return;
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const store = useBoardStore.getState();
    if (frame.type === 'board:hello') {
      if (
        typeof frame.latestSeq !== 'number' ||
        !Number.isFinite(frame.latestSeq)
      ) {
        return;
      }
      attempt = 0;
      await store.handleBoardHello(frame.latestSeq);
      return;
    }
    if (frame.type === 'board:event' && frame.event) {
      const event = frame.event as BoardEvent;
      if (
        event &&
        typeof event === 'object' &&
        typeof event.seq === 'number'
      ) {
        await store.handleBoardEvent(event);
      }
      return;
    }
    if (frame.type === 'workspace:changed') {
      await store.handleWorkspaceChanged();
      return;
    }
    if (frame.type === 'run:status') {
      await store.handleRunStatus(frame);
      return;
    }
    if (frame.type === 'telemetry:event' && frame.event) {
      store.handleTelemetryEvent(frame.event);
    }
  };

  const connect = (): void => {
    if (closed) return;
    reconnectScheduled = false;
    useBoardStore.getState().setConnectionStatus('connecting');
    let ws: BoardSocketLike;
    try {
      ws = factory(url);
    } catch {
      useBoardStore.getState().setConnectionStatus('disconnected');
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (closed) {
        try {
          ws.close(1000, 'client closed');
        } catch {
          // ignore
        }
        return;
      }
      useBoardStore.getState().setConnectionStatus('connected');
    };
    ws.onmessage = (event) => {
      frameChain = frameChain
        .then(() => handleFrame(event.data))
        .catch(() => {});
    };
    ws.onerror = () => {
      if (closed) return;
      try {
        ws.close();
      } catch {
        // ensure reconnect is still scheduled below
      }
      if (socket === ws) socket = null;
      useBoardStore.getState().setConnectionStatus('disconnected');
      scheduleReconnect();
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      if (closed) return;
      useBoardStore.getState().setConnectionStatus('disconnected');
      scheduleReconnect();
    };
  };

  connect();

  return {
    url,
    close(): void {
      closed = true;
      reconnectScheduled = false;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket) {
        const active = socket;
        socket = null;
        active.onopen = null;
        active.onmessage = null;
        active.onerror = null;
        active.onclose = null;
        try {
          active.close(1000, 'client closed');
        } catch {
          // ignore
        }
      }
      useBoardStore.getState().setConnectionStatus('disconnected');
    },
  };
}
