import { useEffect } from 'react';
import { TopBar } from './components/TopBar';
import { ScopeCanvas } from './components/ScopeCanvas';
import { ScopeDrawer } from './components/ScopeDrawer';
import { TelemetryPanel } from './components/TelemetryPanel';
import { createBoardWsClient, type BoardWsClient } from './lib/ws-client';
import { useBoardStore } from './store/board-store';

export function App() {
  const fetchHealth = useBoardStore((state) => state.fetchHealth);
  const fetchInitialSnapshot = useBoardStore(
    (state) => state.fetchInitialSnapshot,
  );

  useEffect(() => {
    void fetchHealth().catch(() => {});
    void fetchInitialSnapshot().catch(() => {});
    const client: BoardWsClient = createBoardWsClient();
    return () => {
      client.close();
    };
  }, [fetchHealth, fetchInitialSnapshot]);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-zinc-950 text-zinc-100">
      <TopBar />
      <main className="flex min-h-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1">
          <ScopeCanvas />
        </div>
        <TelemetryPanel />
      </main>
      <ScopeDrawer />
    </div>
  );
}
