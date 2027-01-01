import { headerCapabilities, runBlockReason } from './ui/runAvailability';
import { type UiTheme, THEME_STORAGE_KEY, parseUiTheme, nextDayNightTheme } from './shared/uiTheme';
import { t, problemText, useLocale, setUiLocale } from './i18n';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {useProjectWorkspaceView} from './ui/useProjectWorkspaceView';
import {reconcileOpenTabs, workspaceViewKey} from './ui/projectWorkspaceView';
import {SprintPanel} from './components/SprintPanel';
import {TrainingControls} from './components/TrainingControls';
import {CoachNotice} from './components/CoachStatusBadge';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { client } from './services/PairCoachClient';
import type { ClientState } from './services/liveTypes';
import { observeWindowPresence } from './services/windowPresence';
import type { EndReason, TrainingScenario } from './types/paircoach';
import { RuntimeStatusV2 } from './components/RuntimeStatusV2';
import { RuntimeSettingsV2 } from './components/RuntimeSettingsV2';
import { HeaderBar } from './components/HeaderBar';
import { DevSimulatorBar } from './components/DevSimulatorBar';
import { FileTree } from './components/FileTree';
import { EditorPanel } from './components/EditorPanel';
import { SessionPanel } from './components/BottomPanel';
import { FinishModal } from './components/FinishModal';
import { ProjectSettingsModal } from './components/ProjectSettingsModal';
import { FolderPicker } from './components/FolderPicker';
import { RecentProjects } from './components/RecentProjects';
import {RECENT_PROJECTS_KEY, parseRecentProjects, rememberProject} from './services/recentProjects';

const SIDEBAR_MAX_VIEWPORT_PERCENT = 70;

function canDraftTaskEdit(state: ClientState) {
  const { taskMode, taskFilePath } = state.scenario;
  return taskMode === 'IMPLEMENTATION' && /\.md$/i.test(taskFilePath) && state.projectSettings.aiConsent &&
    !state.taskReadError && state.files.some(file => file.path === taskFilePath && !file.readOnly && file.loaded !== false);
}

// Both panels expose the same retained operation. Switching panels must never
// start a second request or display an old session's answer in a new one.
function useRuntimeRecovery(state: ClientState) {
  const scope = client.getReportHistoryScope();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{scope: string | null; confirmed: boolean; message: string} | null>(null);
  const required = state.runtime?.reconciliationRequired;
  const message = result?.scope === scope && result.confirmed !== !!required ? result.message : undefined;
  useEffect(() => {
    if (required) setResult(null);
  }, [scope, required]);

  async function check() {
    setChecking(true);
    setResult(null);
    try {
      const confirmed = await client.reconcileRuntimeMutation();
      if (scope !== client.getReportHistoryScope()) return;
      const message = confirmed
        ? t("Potwierdzono rozstrzygnięcie operacji. Sprawdź bieżący stan w sekcji środowiska.")
        : client.getState().runtime?.error ?? t("Nie potwierdzono wyniku. Blokada zachowana.");
      setResult({scope, confirmed, message});
    } catch {
      if (scope === client.getReportHistoryScope()) {
        setResult({scope, confirmed: false, message: t("Nie potwierdzono wyniku. Blokada zachowana.")});
      }
    } finally {
      setChecking(false);
    }
  }

  if (!required && !checking && !message) return null;
  return <div className="flex flex-wrap gap-1">
    {required && <span role="alert" className="text-amber-300">{t("Wynik Run lub zapisu jest nieznany. Nowy Run i zapis zablokowane do autoryzowanego rozstrzygnięcia dokładnego żądania. Ponowne połączenie nie usuwa blokady; nie odświeżaj strony, zachowaj draft. Ręczna edycja i Stop znanego wykonania pozostają dostępne.")}</span>}
    {required && <button type="button" disabled={state.isOffline || checking} onClick={check} className="underline px-2 py-1">
      {checking ? t("Sprawdzanie wyniku…") : t("Sprawdź wynik operacji")}
    </button>}
    {(checking || message) && <span role="status" aria-live="polite">
      {checking ? t("Sprawdzanie autoryzowanego wyniku…") : problemText(message)}
    </span>}
  </div>;
}

function ConnectionStatus({state, hasProject, projectBusy, openExercise, reconnect, recovery}: {
  state: ClientState; hasProject: boolean; projectBusy: boolean; openExercise(): void; reconnect(): void; recovery: React.ReactNode;
}) {
  return (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-relaxed min-w-0 [overflow-wrap:anywhere]" role="status">
        <strong>{state.transportMode === 'LIVE_BACKEND' ? t("LIVE — lokalny backend") : t("MOCK — jawna symulacja, bez zapisu na dysk")}</strong>
        {state.transportMode === 'LIVE_BACKEND' && <>
          <span>{state.isOffline ? t("Synchronizacja / Offline — niepotwierdzone zmiany pozostają lokalne.") : state.pendingPaths.length ? t("Zapis oczekuje na ACK.") : t("Połączono z backendem.")}</span>
          <button className="underline" disabled={state.isOffline||!hasProject||projectBusy} onClick={openExercise}>{t("Otwórz folder…")}</button>
          <button className="underline" onClick={reconnect}>{t("Połącz ponownie")}</button>
        </>}
        {state.connectionError && <span role="alert" className="text-amber-300 break-words">{problemText(state.connectionError)}</span>}
        {recovery}
        {state.storageError && <span role="alert" className="text-rose-300">{problemText(state.storageError)}</span>}
      </div>
  );
}

function EnvironmentDetails({state, runBlocked, openSettings, recovery}: {
  state: ClientState; runBlocked?: string; openSettings(): void; recovery: React.ReactNode;
}) {
  return (
    <div id="project-environment-panel" className="min-w-0 text-xs [overflow-wrap:anywhere]">
        {recovery}
        <RuntimeStatusV2 execution={state.runtime?.execution ?? null} runBlocked={runBlocked} language={state.language ?? null} diagnostics={state.languageDiagnostics}
          run={state.runtime?.run ?? null} connected={!state.isOffline} canExecute={!state.isOffline}
          workspaceVersion={state.workspaceVersion}
          preparation={state.runtime?.maintenance} onPrepare={reconcile=>{void client.prepareRuntimeEnvironment(reconcile);}}
          pending={!!state.runtime?.pending}
          error={state.runtime?.error}
          onRun={mode=>mode==='RUN_TESTS'?client.runTests():client.runMain()} onStop={()=>client.stopExecution()} onSettings={openSettings} />
        {state.languageProblem && <p role="status">{problemText(state.languageProblem)}</p>}
    </div>
  );
}

function workspaceAvailability(state: ClientState) {
  const isLive = state.transportMode === 'LIVE_BACKEND';
  const hasProject = !isLive || !!state.durableProject;
  const hasExercise = !isLive || !!state.durableProject?.exercisePath;
  const emptyWorkspaceLabel = !hasProject ? 'Brak otwartego projektu' : !hasExercise ? 'Brak otwartego ćwiczenia' : undefined;
  return {isLive, hasProject, hasExercise, emptyWorkspaceLabel};
}

function coachHeaderProps(state: ClientState, isLive: boolean, hasExercise: boolean, openSettings: () => void) {
  return {
    writeOwner: state.writeOwner,
    coachMode: state.coachMode,
    aiStatus: state.aiStatus,
    coachStatusContext: {
      consent: state.projectSettings.aiConsent, offline: state.isOffline, exerciseOpen: hasExercise,
      leaseConflict: state.isOffline && state.connectionError?.startsWith('LEASE_CONFLICT:'),
      reason: state.aiStatusReason, diagnostic: state.coachFailure, lifecycle: state.coachSessionLifecycle, presence: state.windowPresence,
    },
    onOpenCoachSettings: hasExercise ? openSettings : undefined,
    onUnmuteCoach: isLive && hasExercise ? () => client.unmuteCoach() : undefined,
    coachModelTier: state.coachModelTier,
    coachModelOptions: state.coachModelOptions,
    coachModelPending: state.coachModelPending || !!state.coachConnectorPending || !!state.coachConnectors?.pendingId,
    coachConnectors: state.coachConnectors,
    coachConnectorPending: state.coachConnectorPending,
    coachConnectorError: state.coachConnectorError,
    onCoachConnector: isLive && hasExercise ? id => void client.setCoachConnector(id) : undefined,
    onCoachModelTier: hasExercise ? tier => void client.setCoachModelTier(tier) : undefined,
    tokenMeter: isLive ? {usage: state.tokenUsage, atOpen: state.tokenUsageAtOpen, offline: state.isOffline,
      receivedAt: state.tokenUsageReceivedAt, projectName: state.durableProject?.name, exerciseOpen: hasExercise} : undefined,
  } satisfies Partial<React.ComponentProps<typeof HeaderBar>>;
}

type PickerMode = NonNullable<React.ComponentProps<typeof FolderPicker>['mode']>;
type ProjectAction = (action: () => Promise<boolean>) => Promise<boolean>;

function WorkspaceSettings({state, projectAction, isRuntimeSettingsOpen, openRuntime, closeRuntime, isSettingsModalOpen, closeSettings,
  folderPickerMode, closePicker, projectBusy, projectActionError, clearError}: {
  state: ClientState; projectAction: ProjectAction;
  isRuntimeSettingsOpen: boolean; openRuntime(): void; closeRuntime(): void;
  isSettingsModalOpen: boolean; closeSettings(): void;
  folderPickerMode: PickerMode | null; closePicker(): void;
  projectBusy: boolean; projectActionError: string; clearError(): void;
}) {
  const isLive = state.transportMode === 'LIVE_BACKEND';
  const canSave = state.writeOwner === 'STUDENT' && !state.runtime?.pending &&
    !state.runtime?.reconciliationRequired && !state.runtime?.maintenance?.blocked;
  return <>
    <RuntimeSettingsV2 open={isRuntimeSettingsOpen} settings={state.projectSettings.rawSettings}
      expectedWorkspaceVersion={state.workspaceVersion} execution={state.runtime?.execution ?? null}
      connected={!state.isOffline} canSave={canSave}
      onSave={(settings,version)=>client.saveRuntimeSettings(settings,version)} onClose={closeRuntime} />
    {/* Project Settings Modal */}
    {folderPickerMode && <FolderPicker key={folderPickerMode+':'+(state.durableProject?.id??'empty')}
      mode={folderPickerMode} actionError={projectActionError} list={(path,signal)=>{
        clearError();
        return client.listFolders(path,signal);
      }}
      open={path=>projectAction(()=>folderPickerMode==='project'?client.openDurableProject(path):client.openProject(path))}
      create={(directory,name)=>projectAction(()=>client.createDurableProject(directory,name))}
      blocked={projectBusy?t('Otwieranie…'):folderPickerMode==='exercise'?client.folderOpenProblem():null}
      onClose={closePicker} />}
    <ProjectSettingsModal
      isOpen={isSettingsModalOpen}
      settings={state.projectSettings}
      settingsVersion={state.workspaceVersion}
      saveProblem={state.connectionError?.startsWith('SETTINGS_UNCONFIRMED: ') ? state.connectionError.slice('SETTINGS_UNCONFIRMED: '.length) : undefined}
      connected={!state.isOffline}
      canSave={!isLive || canSave}
      rootPath={isLive ? state.scenario.title : undefined}
      onOpenRuntimeSettings={isLive ? () => { closeSettings(); openRuntime(); } : undefined}
      onOpenProject={isLive ? (root) => projectAction(()=>client.openProject(root)) : undefined}
      snapshots={state.snapshots}
      snapshotsError={state.snapshotsError}
      onClose={closeSettings}
      onSave={(updated) => client.updateProjectSettings(updated)}
      onRestoreSnapshot={(snapshotId) => {
        client.restoreSnapshotById(snapshotId);
      }}
    />
  </>;
}

type SidebarControls = Pick<ReturnType<typeof useProjectWorkspaceView>, 'sidebarTab' | 'setSidebarTab'>;

function LearningPanel({state, sidebarTab, setSidebarTab, isLive, hasExercise, taskMarkdownContent, openSettings}: SidebarControls & {
  state: ClientState; isLive: boolean; hasExercise: boolean; taskMarkdownContent: string; openSettings(): void;
}) {
  return (
    <div role="tabpanel" id={'sidebar-panel-'+(sidebarTab==='chat'?'chat':'task')} aria-labelledby={'sidebar-tab-'+(sidebarTab==='chat'?'chat':'task')}
      hidden={sidebarTab!=='task'&&sidebarTab!=='chat'} className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {isLive && hasExercise && <TrainingControls key={'training:'+state.durableProject?.exercisePath} showDetails={sidebarTab==='chat'} client={client} state={state} onSettings={openSettings} />}
      {sidebarTab==='task' && isLive && state.durableProject && <SprintPanel
        key={'sprint:'+state.durableProject.id} client={client} state={state} />}
      {sidebarTab==='task' && state.taskReadError && <div role="alert" aria-label={t('Błąd pliku zadania')} className="p-2 text-xs text-amber-300">{t('Błąd pliku zadania')}: {state.taskReadError.path}: {problemText(state.taskReadError.message)}</div>}
      {/* Keep actions outside the chat/markdown scroll viewport. */}
      <div className="flex-1 min-h-[96px] overflow-hidden">
      <SessionPanel key={workspaceViewKey(state.durableProject) ?? state.scenario.id} sidebar activeTab={sidebarTab==='chat'?'chat':'task'} taskContent={taskMarkdownContent}
        chatEntries={state.chatEntries} activeProposal={state.activeProposal} activeRun={state.activeRun} report={null}
        offerTaskEdit={canDraftTaskEdit(state)}
        height={0} isMaximized={false} isCollapsed={false} onSelectTab={tab=>{if(tab==='task'||tab==='chat')setSidebarTab(tab);}}
        onSendMessage={msg=>client.sendChatMessage(msg)} onProposalResponse={(id,accept)=>client.respondToProposal(id,accept)}
        onRetryReport={()=>{}} onToggleCollapse={()=>{}} onToggleMaximize={()=>{}} />
      </div>
    </div>
  );
}

function taskContent(state: ClientState) {
  const taskFile = state.files.find((f) => f.path === state.scenario.taskFilePath);
  return taskFile?.loaded === false && !state.taskReadError ? t('Wczytywanie zadania…') : taskFile?.content ?? t('Treść zadania nie została znaleziona.');
}

function ProjectControls({state, projectBusy, projectAction, recentProjects, recentStorageUnavailable, remove, open}: {
  state: ClientState; projectBusy: boolean; projectAction: ProjectAction;
  recentProjects: ReturnType<typeof parseRecentProjects>; recentStorageUnavailable: boolean;
  remove(path: string): void; open(mode: PickerMode): void;
}) {
  const disabled = projectBusy || state.isOffline;
  return <div className="flex flex-wrap gap-2 text-xs [overflow-wrap:anywhere]">
    {state.durableProject && <strong className="basis-full break-all" title={state.durableProject.projectFile}>{state.durableProject.name}</strong>}
    <button type="button" disabled={disabled} onClick={()=>open('create')} className="underline">{t('Utwórz projekt')}</button>
    <button type="button" disabled={disabled} onClick={()=>open('project')} className="underline">{t('Otwórz projekt')}</button>
    {state.durableProject && <button type="button" disabled={disabled} className="underline"
      onClick={()=>void projectAction(()=>client.closeDurableProject())}>{t('Zamknij projekt')}</button>}
    <RecentProjects projects={recentProjects} disabled={disabled}
      storageUnavailable={recentStorageUnavailable}
      onOpen={path=>void projectAction(()=>client.openDurableProject(path))}
      onRemove={remove}/>
  </div>;
}

export default function App() {
  const [state, setState] = useState(client.getState());
  const locale=useLocale();
  const [theme,setTheme]=useState<UiTheme>(()=>{
    try {return parseUiTheme(window.localStorage.getItem(THEME_STORAGE_KEY));}
    catch {return 'darcula';}
  });
  const [contentFontSize,setContentFontSize]=useState(()=>{
    try {
      const saved=window.localStorage.getItem('paircoach:content-font-size');
      const size=Number(saved);
      return Number.isInteger(size) && size>=10 && size<=30 ? size : 13;
    } catch {return 13;}
  });
  useLayoutEffect(()=>{
    try {window.localStorage.setItem('paircoach:content-font-size',String(contentFontSize));}
    catch { /* Reading controls remain usable without storage. */ }
  },[contentFontSize]);
  useLayoutEffect(()=>{
    document.documentElement.dataset.theme=theme;
    try {window.localStorage.setItem(THEME_STORAGE_KEY,theme);} catch { /* Appearance remains usable without storage. */ }
  },[theme]);
  const [isDevSimulatorOpen, setIsDevSimulatorOpen] = useState(client.transportMode === 'MOCK_SIMULATOR');

  // Resizable panel dimensions
  const [fileTreeWidth, setFileTreeWidth] = useState(340);
  const [bottomPanelHeight, setBottomPanelHeight] = useState(260);
  const [isBottomCollapsed, setIsBottomCollapsed] = useState(false);
  const [isBottomMaximized, setIsBottomMaximized] = useState(false);

  // Modals
  const [isFinishModalOpen, setIsFinishModalOpen] = useState(false);
  const [finishReason, setFinishReason] = useState<EndReason>('COMPLETED');
  const [isRuntimeSettingsOpen,setIsRuntimeSettingsOpen]=useState(false);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [lastReadChat,setLastReadChat]=useState(0);
  const [folderPickerMode,setFolderPickerMode]=useState<PickerMode | null>(null);
  const [projectBusy,setProjectBusy]=useState(false);
  const [projectActionError,setProjectActionError]=useState('');
  const [recentProjects,setRecentProjects]=useState(()=>{
    try {return parseRecentProjects(window.localStorage.getItem(RECENT_PROJECTS_KEY));}
    catch {return [];}
  });
  const [recentStorageUnavailable,setRecentStorageUnavailable]=useState(false);
  useEffect(()=>{
    try {window.localStorage.setItem(RECENT_PROJECTS_KEY,JSON.stringify(recentProjects));setRecentStorageUnavailable(false);}
    catch {setRecentStorageUnavailable(true);}
  },[recentProjects]);
  // Only server-confirmed projects enter the list; canceled/failed attempts never do.
  useEffect(()=>{
    if(state.transportMode!=='LIVE_BACKEND'||!state.durableProject)return;
    const {name,projectFile}=state.durableProject;
    setRecentProjects(entries=>rememberProject(entries,{name,projectFile}));
  },[state.transportMode,state.durableProject?.id,state.durableProject?.name,state.durableProject?.projectFile]);
  const projectActionLock=useRef(false);
  const localeChange=useRef(0);
  const {openTabs, setOpenTabs, sidebarTab, setSidebarTab, bottomTab:activeBottomTab, setBottomTab:setActiveBottomTab,
    captureEditorView, flushWorkspaceView, observeWorkspaceConnection} = useProjectWorkspaceView(client, state, projectBusy, projectChanged => {
    setLastReadChat(0);
    if (!projectChanged) return;
    localeChange.current++;
    // The new snapshot can unmount the picker before its open request resolves.
    setFolderPickerMode(null);
    setProjectActionError('');
    setIsSettingsModalOpen(false);
    setIsFinishModalOpen(false);
    setIsRuntimeSettingsOpen(false);
  });
  useEffect(()=>{if(sidebarTab==='chat')setLastReadChat(state.chatEntries.length);},[sidebarTab,state.chatEntries.length]);
  const {isLive, hasProject, hasExercise, emptyWorkspaceLabel} = workspaceAvailability(state);
  async function changeLocale() {
    const next=locale==='pl'?'en':'pl', request=++localeChange.current;
    const projectId=client.getState().durableProject?.id;
    setProjectActionError('');
    if(!isLive){setUiLocale(next);return;}
    const accepted=await client.setLocale(next);
    if(request!==localeChange.current || client.getState().durableProject?.id !== projectId)return;
    if(accepted)setUiLocale(next);else setProjectActionError(t('Preferencja języka nie została potwierdzona przez serwer.'));
  }
  useEffect(()=>{if(state.locale)setUiLocale(state.locale);},[state.locale]);
  async function projectAction(action:()=>Promise<boolean>) {
    if(projectActionLock.current)return false;
    projectActionLock.current=true;setProjectBusy(true);setProjectActionError('');
    const selected = client.getState().durableProject;
    const scope = workspaceViewKey(selected);
    const reportFailure = (message: string) => {
      if (workspaceViewKey(client.getState().durableProject) === scope) setProjectActionError(message);
    };
    try {
      if(selected?.exercisePath&&!await flushWorkspaceView()) {
        reportFailure(client.getState().projectError??t('Zapis projektu niepotwierdzony'));return false;
      }
      if(await action()) {
        const opened=client.getState().durableProject;
        if(opened)setRecentProjects(entries=>rememberProject(entries,opened));
        return true;
      }
      reportFailure(client.getState().projectError??t('Nie zmieniono bieżącego projektu. Sprawdź komunikat błędu.'));return false;
    }catch(error){reportFailure(error instanceof Error?error.message:String(error));return false;}
    finally {projectActionLock.current=false;setProjectBusy(false);}
  }

  // Splitter dragging refs
  const isDraggingHorizontalRef = useRef(false);
  const isDraggingVerticalRef = useRef(false);

  // Subscribe to client state changes
  useEffect(() => {
    const unsub = client.onStateChanged((newState) => {
      // React may batch an offline/online pair; fence old metadata on each publication.
      observeWorkspaceConnection(newState);
      setState(newState);
      // Clean up deleted/renamed tabs and ensure active path is valid
      setOpenTabs((previous) => reconcileOpenTabs(previous, newState));
    });
    const current = client.getState();
    observeWorkspaceConnection(current);
    setState(current);
    return unsub;
  }, [observeWorkspaceConnection]);

  // Handle Double-Escape Keydown for VETO (<= 400ms interval, !e.repeat)
  useEffect(() => {
    let lastEscape: { time: number; modal: Element | null } | undefined;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat) return;
      const modal = e.target instanceof Element ? e.target.closest('[role="dialog"][aria-modal="true"]') : null;
      const now = Date.now();
      const elapsed = lastEscape ? now - lastEscape.time : Infinity;
      // Dismissing a dialog must not arm a veto in another dialog or in the editor.
      if (lastEscape?.modal === modal && elapsed > 0 && elapsed <= 400) {
        e.preventDefault();
        e.stopPropagation();
        client.triggerVeto('KEY_DOUBLE_ESC');
        lastEscape = undefined;
      } else {
        lastEscape = { time: now, modal };
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, []);

  // Presence detection: Page Visibility API & Window focus/blur
  useEffect(() => observeWindowPresence(document, window, presence => client.sendWindowState(presence)), []);

  // Resizable Splitter mouse handlers
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isDraggingHorizontalRef.current) {
        const newWidth = Math.min(window.innerWidth * SIDEBAR_MAX_VIEWPORT_PERCENT / 100, Math.max(160, e.clientX));
        setFileTreeWidth(newWidth);
      }
      if (isDraggingVerticalRef.current) {
        const newHeight = Math.max(120, Math.min(window.innerHeight - 150, window.innerHeight - e.clientY));
        setBottomPanelHeight(newHeight);
      }
    };

    const handleMouseUp = () => {
      isDraggingHorizontalRef.current = false;
      isDraggingVerticalRef.current = false;
      document.body.style.cursor = 'default';
      document.body.style.userSelect = 'auto';
    };

    const handleResize = () => setFileTreeWidth(width => Math.min(width, window.innerWidth * SIDEBAR_MAX_VIEWPORT_PERCENT / 100));
    window.addEventListener('resize', handleResize);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  // Tab management
  const handleSelectTab = (path: string) => {
    if(!openTabs.includes(path)&&openTabs.length>=100){setProjectActionError(t('Otwartych jest już 100 plików. Zamknij zakładkę przed otwarciem kolejnego pliku.'));return;}
    // A cached file can be selected synchronously and already be present
    // when React processes the queued update.
    client.selectFile(path);
    setOpenTabs(prev => prev.includes(path) ? prev : [...prev, path]);
  };

  const handleCloseTab = (path: string) => {
    const nextTabs = openTabs.filter((t) => t !== path);
    if (state.activePath !== path) return setOpenTabs(nextTabs);
    const nextActive = nextTabs.at(-1) ?? state.files.find(file => file.kind === 'FILE' && file.path !== path)?.path;
    if (!nextActive) return;
    setOpenTabs(nextTabs);
    client.selectFile(nextActive);
  };

  const handleScenarioChange = (scenario: TrainingScenario) => {
    client.loadScenario(scenario);
    setOpenTabs([scenario.files[0].path]);

  };

  const handleOpenFinish = (reason: 'COMPLETED' | 'ABANDONED') => {
    setFinishReason(reason);
    setIsFinishModalOpen(true);
  };

  const handleConfirmFinish = (reason: EndReason) => {
    setIsFinishModalOpen(false);
    client.finishSession(reason);
    setActiveBottomTab('report');
    setIsBottomCollapsed(false);
  };

  const taskMarkdownContent = taskContent(state);
  const runBlocked = runBlockReason(state);
  const recovery = useRuntimeRecovery(state);
  const connectionStatus = <ConnectionStatus state={state} projectBusy={projectBusy} hasProject={hasProject}
    recovery={recovery} openExercise={() => setFolderPickerMode('exercise')}
    reconnect={() => {setProjectActionError('');client.reconnect();}} />;
  const environmentDetails = isLive && <EnvironmentDetails state={state} runBlocked={runBlocked}
    recovery={recovery} openSettings={() => setIsRuntimeSettingsOpen(true)} />;
  const projectControls = <ProjectControls state={state} projectBusy={projectBusy} projectAction={projectAction}
    recentProjects={recentProjects} recentStorageUnavailable={recentStorageUnavailable}
    remove={path=>setRecentProjects(entries=>entries.filter(entry=>entry.projectFile!==path))}
    open={mode=>{setProjectActionError('');setFolderPickerMode(mode);}} />;
  const projectFooter = <div className="space-y-2">
    {isLive && projectControls}
    {connectionStatus}
  </div>;

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-zinc-950 font-sans text-zinc-100"
      style={{'--pc-reading-scale':contentFontSize/13} as React.CSSProperties}>
      {/* Top Header Bar */}
      <HeaderBar
        emptyWorkspaceLabel={emptyWorkspaceLabel}
        theme={theme}
        onToggleTheme={()=>setTheme(nextDayNightTheme)}
        onSelectVampire={()=>setTheme('vampire')}
        locale={locale}
        onToggleLocale={()=>void changeLocale()}
        contentFontSize={contentFontSize}
        onDecreaseContentFont={()=>setContentFontSize(size=>Math.max(10,size-1))}
        onIncreaseContentFont={()=>setContentFontSize(size=>Math.min(30,size+1))}
        {...coachHeaderProps(state, isLive, hasExercise, () => setIsSettingsModalOpen(true))}
        sessionReady={!isLive || (!projectBusy && client.getReportHistoryScope() !== null)}
        sessionStatus={state.sessionStatus}
        elapsedMs={state.elapsedMs}
        limitMs={state.limitMs}
        pauseOnHidden={state.pauseOnHidden}
        taskMode={state.scenario.taskMode}
        capabilities={headerCapabilities(state, runBlocked)}
        executionStatus={state.activeRun?.status || 'IDLE'}
        isDevSimulatorOpen={isDevSimulatorOpen}
        onEmergencyVeto={() => client.triggerVeto('EMERGENCY_BUTTON')}
        onStartTimer={() => client.startTimer()}
        onPauseTimer={() => client.pauseTimer()}
        onResumeTimer={() => client.resumeTimer()}
        onTogglePauseOnHidden={(val) => client.setPauseOnHidden(val)}
        onRunMain={() => {
          client.runMain();
          setActiveBottomTab('console');
          setIsBottomCollapsed(false);
        }}
        onRunTests={() => {
          client.runTests();
          setActiveBottomTab('console');
          setIsBottomCollapsed(false);
        }}
        onStopExecution={() => client.stopExecution()}
        onOpenFinishModal={handleOpenFinish}
        onToggleDevSimulator={() => setIsDevSimulatorOpen(!isDevSimulatorOpen)}
      />

      {isLive && hasExercise && <CoachNotice key={state.durableProject?.exercisePath} state={state} />}
      {(projectActionError||state.projectError) && <div role="alert" className="shrink-0 border-b border-rose-700 bg-rose-950 px-3 py-2 text-xs text-rose-200 break-words">
        {problemText(projectActionError||state.projectError)}
      </div>}
      {/* Dev Simulator Bar (Togglable) */}
      {isDevSimulatorOpen && (
        <DevSimulatorBar
          transportMode={state.transportMode}
          onTransportMode={(mode) => client.setTransportMode(mode)}
          currentScenarioId={state.scenario.id}
          isOffline={state.isOffline}
          onSelectScenario={handleScenarioChange}
          onStartCoachDemo={() => client.devStartCoachDemo()}
          onShowBubble={(severity, text, line) => client.devShowBubble(severity, text, line)}
          onShowPointer={(start, end) => client.devShowPointer(start, end)}
          onTriggerProposal={(type) => client.devTriggerProposal(type)}
          onExternalFileSync={() => client.devSimulateExternalSync()}
          onToggleOffline={() => client.devToggleOffline()}
          onSimulateReportFailure={() => client.finishSession('COMPLETED', true)}
        />
      )}

      {/* Main Workspace Area */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {/* Left Panel: File Tree */}
        <aside style={{ width: `min(${fileTreeWidth}px, ${SIDEBAR_MAX_VIEWPORT_PERCENT}vw)` }} className="shrink-0 h-full min-w-0 overflow-hidden flex flex-col border-r border-zinc-800">
          <div role="tablist" aria-label={t('Panel projektu')} className="flex flex-wrap gap-1 p-1 border-b border-zinc-800 text-[11px]">
            {(['files','task','chat','environment'] as const).map(tab=><button key={tab} id={'sidebar-tab-'+tab} type="button" role="tab"
              aria-selected={sidebarTab===tab} aria-controls={'sidebar-panel-'+tab}
              onClick={()=>setSidebarTab(tab)} className={'px-2 py-1 rounded '+(sidebarTab===tab?'bg-zinc-700 text-zinc-100':'text-zinc-400 hover:bg-zinc-800')}>
              {t(tab==='files'?'Pliki projektu':tab==='task'?'Zadanie':tab==='chat'?'Czat':'Środowisko')}
              {tab==='chat' && (state.chatEntries.length>lastReadChat || state.activeProposal) && <span aria-label={t('Nieprzeczytane wiadomości')} className="ml-1 text-purple-300">●</span>}
            </button>)}
          </div>
          <div role="tabpanel" id="sidebar-panel-files" aria-labelledby="sidebar-tab-files" hidden={sidebarTab!=='files'} className="flex-1 min-h-0">
          {!hasExercise ? <div className="p-3 text-sm space-y-3 overflow-y-auto h-full">
            <p>{t(hasProject?'Brak otwartego ćwiczenia.':'Nie ma otwartego projektu.')}</p>
            <p className="text-zinc-400">{t('Utwórz lub otwórz projekt, a następnie wybierz folder ćwiczenia.')}</p>
            {projectControls}{connectionStatus}
          </div> : <FileTree
            footer={projectFooter}
            files={state.files}
            activePath={state.activePath}
            taskFilePath={state.scenario.taskFilePath}
            reviewNotesPath={state.scenario.reviewNotesPath}
            taskMode={state.scenario.taskMode}
            onSelectFile={handleSelectTab}
            onCreateFile={(path) => client.createFile(path)}
            onRenameFile={(oldP, newP) => client.renameFile(oldP, newP)}
            onDeleteFile={(p) => client.deleteFile(p)}
            onOpenSettings={() => setIsSettingsModalOpen(true)}
          />}
          </div>
          <div role="tabpanel" id="sidebar-panel-environment" aria-labelledby="sidebar-tab-environment" hidden={sidebarTab!=='environment'} className="flex-1 min-h-0 overflow-y-auto p-2">{environmentDetails}</div>
          <LearningPanel state={state} isLive={isLive} hasExercise={hasExercise}
            sidebarTab={sidebarTab} setSidebarTab={setSidebarTab} taskMarkdownContent={taskMarkdownContent}
            openSettings={() => setIsSettingsModalOpen(true)} />
        </aside>

        {/* Horizontal Resizable Splitter */}
        <div
          onMouseDown={() => {
            isDraggingHorizontalRef.current = true;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
          }}
          className="w-1 hover:w-1.5 bg-zinc-800 hover:bg-blue-500 cursor-col-resize transition-all z-10 shrink-0"
          title={t("Przeciągnij, aby zmienić szerokość drzewa plików")}
        />

        {/* Center & Bottom: Editor and Bottom Panels */}
        <div className="flex-1 min-h-0 min-w-0 flex flex-col h-full overflow-hidden">
          {/* Middle: Shared Monaco Editor */}
          <div className="flex-1 min-h-0 overflow-hidden relative">
            <EditorPanel
              emptyWorkspaceLabel={emptyWorkspaceLabel}
              theme={theme}
              contentFontSize={contentFontSize}
              initialEditorViews={state.durableProject?.workspace.editorViews}
              onEditorViewChange={captureEditorView}
              key={(state.durableProject?.id??'mock')+':'+state.scenario.id}
              projectId={state.scenario.id}
              languageBinding={client.getEditorLanguageBinding()}
              files={state.files}
              openTabs={openTabs}
              activePath={state.activePath}
              writeOwner={state.writeOwner}
              isOffline={state.isOffline}
              pendingPaths={state.pendingPaths}
              controlEpoch={state.controlEpoch}
              fileConflict={state.fileConflict}
              activePointer={state.activePointer}
              activeHintBubble={state.activeHintBubble}
              activeProposal={state.activeProposal}
              isBottomPanelVisible={sidebarTab==='chat'}
              activeBottomTab={sidebarTab}
              onOpenChat={()=>setSidebarTab('chat')}
              onSelectTab={handleSelectTab}
              onCloseTab={handleCloseTab}
              onContentChange={(path, content) => client.saveFileContent(path, content)}
              onDismissBubble={() => client.dismissHintBubble()}
              onBubblePosChange={(x, y) => client.updateBubblePos(x, y)}
              onProposalResponse={(id, accept) => client.respondToProposal(id, accept)}
              onResolveConflict={(choice) => client.resolveConflict(choice)}
            />
          </div>

          {/* Vertical Resizable Splitter */}
          {!isBottomCollapsed && !isBottomMaximized && (
            <div
              onMouseDown={() => {
                isDraggingVerticalRef.current = true;
                document.body.style.cursor = 'row-resize';
                document.body.style.userSelect = 'none';
              }}
              className="h-1 hover:h-1.5 bg-zinc-800 hover:bg-blue-500 cursor-row-resize transition-all z-10 shrink-0"
              title={t("Przeciągnij, aby zmienić wysokość dolnego panelu")}
            />
          )}

          {/* Bottom Panel: Zadanie, Czat, Konsola, Raport */}
          <SessionPanel
            activeTab={activeBottomTab}
            taskContent={taskMarkdownContent}
            chatEntries={state.chatEntries}
            activeProposal={state.activeProposal}
            activeRun={state.activeRun}
            workspaceVersion={state.workspaceVersion}
            report={state.report}
            reportHistorySource={state.transportMode === 'LIVE_BACKEND' ? client : undefined}
            reportHistoryScope={client.getReportHistoryScope()}
            height={bottomPanelHeight}
            isMaximized={isBottomMaximized}
            isCollapsed={isBottomCollapsed}
            onSelectTab={tab=>{if(tab==='console'||tab==='report')setActiveBottomTab(tab);}}
            onSendMessage={(msg) => client.sendChatMessage(msg)}
            onProposalResponse={(id, accept) => client.respondToProposal(id, accept)}
            onRetryReport={() => client.retryReport()}
            onToggleCollapse={() => setIsBottomCollapsed(!isBottomCollapsed)}
            onToggleMaximize={() => setIsBottomMaximized(!isBottomMaximized)}
          />
        </div>
      </div>

      {/* Finish Session Confirmation Modal */}
      <FinishModal
        isOpen={isFinishModalOpen}
        initialReason={finishReason}
        onClose={() => setIsFinishModalOpen(false)}
        onConfirm={handleConfirmFinish}
      />

      <WorkspaceSettings state={state} projectAction={projectAction}
        isRuntimeSettingsOpen={isRuntimeSettingsOpen} openRuntime={() => setIsRuntimeSettingsOpen(true)} closeRuntime={() => setIsRuntimeSettingsOpen(false)}
        isSettingsModalOpen={isSettingsModalOpen} closeSettings={() => setIsSettingsModalOpen(false)}
        folderPickerMode={folderPickerMode} closePicker={() => setFolderPickerMode(null)}
        projectBusy={projectBusy} projectActionError={projectActionError} clearError={() => setProjectActionError('')} />
    </div>
  );
}
