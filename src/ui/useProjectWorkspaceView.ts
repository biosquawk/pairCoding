import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {DurableProject, ProjectEditorView, ProjectWorkspace} from '../shared/durable-project';
import type {ClientState} from '../services/liveTypes';
import {createWorkspaceViewQueue, hasWorkspaceSession, restoreWorkspaceView, snapshotWorkspaceView, workspaceViewKey} from './projectWorkspaceView';

const VIEW_SAVE_MS = 180;
type Timer = ReturnType<typeof globalThis.setTimeout>;
type ViewPort = {getState(): ClientState; saveProjectWorkspace(view: ProjectWorkspace): Promise<boolean>};
interface RestoredView {
  key: string | null;
  project: DurableProject | null;
  editorViews: Record<string, ProjectEditorView>;
}

export function useProjectWorkspaceView(client: ViewPort, state: ClientState, projectBusy: boolean,
  onRestore: (projectChanged: boolean) => void) {
  const [openTabs, setOpenTabs] = useState(state.activePath ? [state.activePath] : []);
  const [sidebarTab, setSidebarTab] = useState<NonNullable<ProjectWorkspace['sidebarTab']>>('files');
  const [bottomTab, setBottomTab] = useState<NonNullable<ProjectWorkspace['bottomTab']>>('console');
  const [restored, setRestored] = useState<RestoredView | null>(null);
  const latestRestore = useRef(restored);
  const [viewRevision, setViewRevision] = useState(0);
  const viewTimer = useRef<Timer | undefined>(undefined);
  const saveTimer = useRef<Timer | undefined>(undefined);
  const [queue] = useState(() => createWorkspaceViewQueue(() => client.getState(), view => client.saveProjectWorkspace(view)));
  const isLive = state.transportMode === 'LIVE_BACKEND';
  const key = workspaceViewKey(state.durableProject);
  const hasSnapshot = hasWorkspaceSession(state);

  useLayoutEffect(() => {
    if (!isLive || latestRestore.current?.key === key) return;
    clearTimeout(viewTimer.current);
    viewTimer.current = undefined;
    const view = restoreWorkspaceView(state.durableProject, latestRestore.current?.project ?? null);
    const binding = {key, project: state.durableProject, editorViews: view.editorViews};
    latestRestore.current = binding;
    setRestored(binding);
    setOpenTabs(view.openTabs);
    setSidebarTab(view.sidebarTab);
    setBottomTab(view.bottomTab);
    onRestore(view.projectChanged);
  }, [isLive, key]);

  // A render with previous tabs cannot schedule a write for a newly restored scope.
  const owner = restored?.key === key ? restored : null;
  const snapshot = (view: RestoredView) => snapshotWorkspaceView(openTabs, state.activePath, sidebarTab, bottomTab, view.editorViews);

  useEffect(() => {
    if (!isLive || !hasSnapshot || projectBusy || !owner) return;
    // Bind the timer now: do not manufacture a new lease after a disconnect.
    const lease = queue.current(owner.key);
    if (!lease) return;
    const timer = setTimeout(() => {
      if (latestRestore.current === owner) void queue.save(lease, snapshot(owner)).catch(() => false);
    }, VIEW_SAVE_MS);
    saveTimer.current = timer;
    return () => clearTimeout(timer);
  }, [isLive, hasSnapshot, projectBusy, owner, openTabs, state.activePath, sidebarTab, bottomTab, viewRevision]);

  useEffect(() => () => clearTimeout(viewTimer.current), []);

  function captureEditorView(path: string, view: ProjectEditorView) {
    if (!owner?.key || latestRestore.current !== owner || workspaceViewKey(client.getState().durableProject) !== owner.key) return;
    owner.editorViews[path] = view;
    viewTimer.current ??= setTimeout(() => {
      viewTimer.current = undefined;
      setViewRevision(revision => revision + 1);
    }, VIEW_SAVE_MS);
  }

  function flushWorkspaceView(): Promise<boolean> {
    clearTimeout(saveTimer.current);
    if (!owner || latestRestore.current !== owner) return Promise.resolve(false);
    return queue.save(queue.current(owner.key), snapshot(owner));
  }

  return {openTabs, setOpenTabs, sidebarTab, setSidebarTab, bottomTab, setBottomTab,
    captureEditorView, flushWorkspaceView, observeWorkspaceConnection: queue.observe};
}
