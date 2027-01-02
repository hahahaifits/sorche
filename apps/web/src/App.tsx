import { useEffect } from 'react';
import { BottomDock } from './components/BottomDock';
import { CreateScopeModal } from './components/CreateScopeModal';
import { ScopeCanvas } from './components/ScopeCanvas';
import { ScopeDrawer } from './components/ScopeDrawer';
import { ScopeSidebar } from './components/ScopeSidebar';
import { TopBar } from './components/TopBar';
import { WelcomeScreen } from './components/WelcomeScreen';
import { createBoardWsClient, type BoardWsClient } from './lib/ws-client';
import { useBoardStore } from './store/board-store';

export function App() {
  const workspace = useBoardStore((state) => state.workspace);

  useEffect(() => {
    let cancelled = false;
    let client: BoardWsClient | null = null;
    const start = async (): Promise<void> => {
      await useBoardStore.getState().bootstrapStudio().catch(() => {});
      if (cancelled) return;
      client = createBoardWsClient();
    };
    void start();
    return () => {
      cancelled = true;
      client?.close();
    };
  }, []);

  if (!workspace) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-zinc-950 font-mono text-xs text-zinc-500">
        Booting SOrche Studio…
      </div>
    );
  }

  if (!workspace.opened) {
    return <WelcomeScreen />;
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-zinc-950 text-zinc-100">
      <TopBar />
      <div className="flex min-h-0 flex-1">
        <ScopeSidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="relative min-h-0 flex-1">
            <ScopeCanvas />
          </div>
          <BottomDock />
        </main>
      </div>
      <ScopeDrawer />
      <CreateScopeModal />
    </div>
  );
}
