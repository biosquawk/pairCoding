import type {DurableProject, ProjectEditorView, ProjectWorkspace} from '../shared/durable-project';
import type {ClientState} from '../services/liveTypes';

type WorkspaceConnection = Pick<ClientState, 'transportMode' | 'durableProject' | 'isOffline' | 'coachSessionLifecycle'>;
type TabInventory = WorkspaceConnection & Pick<ClientState, 'files' | 'activePath'>;

export function hasWorkspaceSession(state: WorkspaceConnection): boolean {
  // A connected exercise can start at workspace version zero.
  return state.transportMode === 'LIVE_BACKEND' && !state.isOffline &&
    state.coachSessionLifecycle !== undefined && !!state.durableProject?.exercisePath;
}

export function reconcileOpenTabs(previous: string[], state: TabInventory): string[] {
  // Keep the restored tabs until an authoritative exercise inventory arrives.
  if (state.transportMode === 'LIVE_BACKEND' && state.durableProject?.exercisePath && !hasWorkspaceSession(state)) return previous;

  const filePaths = new Set(state.files.filter(file => file.kind === 'FILE').map(file => file.path));
  const tabs = previous.filter(path => filePaths.has(path));
  if (filePaths.has(state.activePath) && !tabs.includes(state.activePath)) tabs.push(state.activePath);
  const firstPath = filePaths.values().next().value;
  if (tabs.length === 0 && firstPath !== undefined) tabs.push(firstPath);
  return tabs.length === previous.length && tabs.every((path, index) => path === previous[index]) ? previous : tabs;
}

export function workspaceViewKey(project: DurableProject | null): string | null {
  return project ? JSON.stringify([project.id, project.exercisePath]) : null;
}

export function restoreWorkspaceView(project: DurableProject | null, previous: DurableProject | null) {
  const sameProject = !!project && previous?.id === project.id;
  const previousAttempt = previous?.sprint?.activeAttemptId;
  const nextAttempt = project?.sprint?.activeAttemptId;
  // New exercises normally restore their saved panel; sprint Next stays on task work.
  const sprintTransition = sameProject && previousAttempt && nextAttempt && previousAttempt !== nextAttempt;
  const workspace = project?.workspace;
  return {
    projectChanged: previous?.id !== project?.id,
    openTabs: workspace?.openTabs ?? [],
    sidebarTab: sprintTransition ? 'task' as const : workspace?.sidebarTab ?? 'files',
    bottomTab: workspace?.bottomTab ?? 'console',
    editorViews: Object.assign(Object.create(null) as Record<string, ProjectEditorView>, structuredClone(workspace?.editorViews ?? {})),
  };
}

export function snapshotWorkspaceView(openTabs: string[], path: string,
  sidebarTab: ProjectWorkspace['sidebarTab'], bottomTab: ProjectWorkspace['bottomTab'],
  editorViews: Record<string, ProjectEditorView>): ProjectWorkspace {
  const tabs = openTabs.filter(Boolean);
  const included = new Set(tabs);
  return {openTabs: tabs, activePath: included.has(path) ? path : null, sidebarTab, bottomTab,
    editorViews: Object.fromEntries(Object.entries(editorViews).filter(([file]) => included.has(file)))};
}

function writableKey(state: WorkspaceConnection): string | null {
  return hasWorkspaceSession(state) ? workspaceViewKey(state.durableProject) : null;
}

// Object identity fences a connection interval, even if reconnect restores the same key.
interface ViewLease { key: string; revision: number }

/** Metadata only. Never calls selection, autosave, or any source-edit command. */
export function createWorkspaceViewQueue(read: () => WorkspaceConnection, persist: (view: ProjectWorkspace) => Promise<boolean>) {
  let lease: ViewLease | null = null;
  let tail = Promise.resolve(true);
  function observe(state: WorkspaceConnection): ViewLease | null {
    const key = writableKey(state);
    if (key === null) lease = null;
    else if (lease?.key !== key) lease = {key, revision: 0};
    return lease;
  }
  function current(owner: string | null): ViewLease | null {
    const active = observe(read());
    return active?.key === owner ? active : null;
  }
  function save(expected: ViewLease | null, view: ProjectWorkspace): Promise<boolean> {
    if (!expected || current(expected.key) !== expected) return Promise.resolve(false);
    const revision = ++expected.revision;
    const operation = tail.catch(() => false).then(async () => {
      if (current(expected.key) !== expected) return false;
      if (revision !== expected.revision) return true; // A newer same-scope view replaces this one.
      const saved = await persist(view);
      return saved && current(expected.key) === expected;
    });
    tail = operation;
    return operation;
  }
  return {observe, current, save};
}
