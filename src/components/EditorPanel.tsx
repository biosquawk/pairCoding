import { type UiTheme, monacoThemeName } from '../shared/uiTheme';
import { VAMPIRE_MONACO_THEME } from '../shared/vampireMonacoTheme';
import { t, problemText } from '../i18n';
import '../shared/monacoSetup';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Editor, { Monaco, OnMount } from '@monaco-editor/react';
import type {ProjectWorkspace} from '../shared/durable-project';
import type * as monacoType from 'monaco-editor';
import { MonacoLspBridge, SAFE_SUGGEST_OPTIONS, disableNativeCompletionProviders, toModelUri, fromModelUri, normalizeContent, type EditorLanguageBinding } from '../services/monacoLspBridge';
import { createBuiltinLanguageRegistry, languageForPath } from '../services/builtinLanguageRegistry';
import { observeMonacoViewP2 } from '../services/editorViewP2';
import { CoachHintBubble as HintBubble } from './CoachHintBubble';
import type { HintRect } from './hintBubbleGeometryP2';
import { client } from '../services/PairCoachClient';
import type { EditHistoryAction, EditHistoryStatus } from '../shared/editHistory';
import {
  ActionProposal,
  CoachEditStep,
  CoachHintBubble,
  CoachPointer,
  FileConflict,
  ProjectFile,
  WriteOwner,
} from '../types/paircoach';
import {
  AlertTriangle,
  Bot,
  Info,
  ShieldAlert,
  Undo2,
  Redo2,
  X,
} from 'lucide-react';

type EditorFileScope = { projectId: string; activePath: string };
const sameEditorFile = (scope: EditorFileScope | null, projectId: string, path: string | null) =>
  scope?.projectId === projectId && scope.activePath === path;

export interface EditorPanelProps {
  emptyWorkspaceLabel?: string;
  theme?: UiTheme;
  contentFontSize?: number;
  initialEditorViews?:ProjectWorkspace['editorViews'];
  onEditorViewChange?:(path:string,view:NonNullable<ProjectWorkspace['editorViews']>[string])=>void;
  /** Optional wave1 injection; transport owner must provide the synchronous pre-CONTROL_PREPARE hook. */
  languageBinding?: EditorLanguageBinding;
  projectId: string;
  files: ProjectFile[];
  openTabs: string[];
  activePath: string;
  writeOwner: WriteOwner;
  isOffline?: boolean;
  pendingPaths?: string[];
  controlEpoch: number;
  fileConflict: FileConflict | null;
  activePointer: CoachPointer | null;
  activeHintBubble: CoachHintBubble | null;
  activeProposal: ActionProposal | null;
  isBottomPanelVisible: boolean;
  onOpenChat?:()=>void;
  activeBottomTab: string;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onContentChange: (path: string, content: string) => void;
  onDismissBubble: () => void;
  onBubblePosChange: (x: number, y: number) => void;
  onProposalResponse: (proposalId: string, accept: boolean) => void;
  onResolveConflict: (choice: 'KEEP_LOCAL' | 'LOAD_DISK') => void;
}

function modelPath(model: monacoType.editor.ITextModel | null, scope: string) {
  try { return model ? fromModelUri(scope,model.uri.toString()) : null; } catch { return null; }
}

function editableFile(file: ProjectFile | undefined) {
  return !!file && file.loaded !== false && !file.readOnly;
}

function editorLocked(file: ProjectFile | undefined, owner: WriteOwner, offline: boolean | undefined, historyBusy: boolean) {
  return historyBusy || owner === 'COACH' || (owner === 'SYNCING' && !offline) || !editableFile(file);
}

function historyActions(status: EditHistoryStatus | undefined, file: ProjectFile | undefined, available: boolean, pending: boolean) {
  const current = status && status.path === file?.path && status.documentVersion === file.version ? status : null;
  return {canUndo:available && (pending || !!current?.undo), canRedo:available && !pending && !!current?.redo};
}

function historyKey(event: monacoType.IKeyboardEvent, monaco: Monaco): EditHistoryAction | undefined {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey) return;
  if (event.keyCode === monaco.KeyCode.KeyZ) return event.shiftKey ? 'REDO' : 'UNDO';
  if (event.keyCode === monaco.KeyCode.KeyY) return 'REDO';
}

type HistoryProps = Pick<EditorPanelProps, 'projectId' | 'activePath' | 'writeOwner' | 'isOffline' | 'fileConflict'> & {
  activeFile: ProjectFile | undefined;
  pendingEdit: boolean;
  editorRef: React.RefObject<monacoType.editor.IStandaloneCodeEditor | null>;
  monacoRef: React.RefObject<Monaco | null>;
  editorGeneration: number;
};

function useEditorHistory({projectId,activePath,activeFile,writeOwner,isOffline,fileConflict,pendingEdit,
  editorRef,monacoRef,editorGeneration}: HistoryProps) {
  const liveHistory = client.getState().transportMode === 'LIVE_BACKEND';
  const historyViewScope = client.getEditorViewScope();
  const [history, setHistory] = useState<{scope: string | null; status: EditHistoryStatus} | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const historyInFlight = useRef<EditorFileScope | null>(null);
  const historyScope = useRef({ projectId, activePath });
  historyScope.current = { projectId, activePath };
  const activeHistoryBusy = sameEditorFile(historyInFlight.current, projectId, activePath);
  const editable = editableFile(activeFile);
  const readOnly = editorLocked(activeFile, writeOwner, isOffline, activeHistoryBusy);
  const historyEditable = liveHistory && editable && writeOwner === 'STUDENT' && !isOffline && !fileConflict;
  const {canUndo,canRedo} = historyActions(history?.scope === historyViewScope ? history.status : undefined,
    activeFile, historyEditable && !historyBusy, pendingEdit);
  const syncEditorReadOnly = (state: ReturnType<typeof client.getState>) => {
    const editor = editorRef.current;
    const path = modelPath(editor?.getModel() ?? null, state.scenario.id);
    const file = path ? state.files.find(item => item.path === path) : undefined;
    const busy = sameEditorFile(historyInFlight.current, state.scenario.id, path);
    editor?.updateOptions({ readOnly: editorLocked(file, state.writeOwner, state.isOffline, busy) });
  };

  useEffect(() => {
    if (!historyEditable || pendingEdit) return;
    const request = new AbortController();
    const current = () => !request.signal.aborted && historyViewScope === client.getEditorViewScope();
    void client.fileHistory(activePath, request.signal).then(status => {
      if (current()) setHistory(status && {scope: historyViewScope, status});
    }).catch(() => { if (current()) setHistory(null); });
    return () => request.abort();
  }, [projectId, activePath, activeFile?.version, historyEditable, pendingEdit, historyViewScope]);

  const changeHistory = async (action: EditHistoryAction) => {
    if (historyInFlight.current || (action === 'UNDO' ? !canUndo : !canRedo)) return;
    historyInFlight.current = { projectId, activePath };
    editorRef.current?.updateOptions({ readOnly: true });
    setHistoryBusy(true);
    try {
      const status = await client.changeFileHistory(activePath, action);
      if (sameEditorFile(historyScope.current, projectId, activePath) && historyViewScope === client.getEditorViewScope()) {
        if (status) setHistory({scope: historyViewScope, status});
        editorRef.current?.focus();
      }
    } finally {
      historyInFlight.current = null;
      syncEditorReadOnly(client.getState());
      setHistoryBusy(false);
    }
  };
  const historyShortcut = useRef(changeHistory);
  historyShortcut.current = changeHistory;

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !liveHistory) return;
    const listener = editor.onKeyDown(event => {
      if (isOffline) return;
      const action = historyKey(event,monaco);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      void historyShortcut.current(action);
    });
    const paste = editor.onDidPaste(() => {
      const path = modelPath(editor.getModel(), client.getState().scenario.id);
      if (path) client.noteFilePaste(path);
    });
    return () => { listener.dispose(); paste.dispose(); };
  }, [editorGeneration, liveHistory, isOffline]);
  return {liveHistory,changeHistory,canUndo,canRedo,syncEditorReadOnly,readOnly};
}

type TabProps = Pick<EditorPanelProps, 'openTabs' | 'activePath' | 'onSelectTab' | 'onCloseTab' |
  'emptyWorkspaceLabel' | 'writeOwner' | 'isOffline'> & Pick<ReturnType<typeof useEditorHistory>,
  'liveHistory' | 'canUndo' | 'canRedo' | 'changeHistory'> & {activeFile?:ProjectFile;pendingPaths:string[]};

function EditorTabs({openTabs,activePath,onSelectTab,onCloseTab,activeFile,emptyWorkspaceLabel,writeOwner,isOffline,
  pendingPaths,liveHistory,canUndo,canRedo,changeHistory}: TabProps) {
  return (
    <div className="flex items-center justify-between bg-zinc-950 border-b border-zinc-800 px-2 py-1 select-none overflow-x-auto">
      <div role="tablist" aria-label={t("Otwarte pliki")} className="flex items-center gap-1 min-w-0">
        {openTabs.map((tabPath) => {
          const isActive = tabPath === activePath;
          const fileName = tabPath.split('/').pop() || tabPath;
          return (
            <div
              key={tabPath}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onSelectTab(tabPath); } }}
              onClick={() => onSelectTab(tabPath)}
              className={`flex items-center gap-2 px-3 py-1 text-xs rounded-t cursor-pointer border-t-2 transition-all ${
                isActive
                  ? 'bg-zinc-900 text-zinc-100 border-blue-500 font-semibold'
                  : 'bg-zinc-950/60 text-zinc-400 border-transparent hover:bg-zinc-900/40 hover:text-zinc-200'
              }`}
            >
              <span className="truncate max-w-[140px]">{fileName}</span>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tabPath);
                }}
                className="p-0.5 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-300"
                title={t("Zamknij zakładkę (plik pozostaje w projekcie)")}
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
      </div>

      {liveHistory && activeFile && (
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button type="button" aria-label={t('Cofnij zmianę')} title={t('Cofnij zmianę') + ' (Ctrl/Cmd+Z)'}
            aria-keyshortcuts="Control+Z Meta+Z" disabled={!canUndo} onClick={() => void changeHistory('UNDO')}
            className="rounded p-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"><Undo2 size={16} /></button>
          <button type="button" aria-label={t('Ponów zmianę')} title={t('Ponów zmianę') + ' (Ctrl+Y / Cmd+Shift+Z)'}
            aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Shift+Z" disabled={!canRedo} onClick={() => void changeHistory('REDO')}
            className="rounded p-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"><Redo2 size={16} /></button>
        </div>
      )}
      {/* Right Tab Status Label */}
      <div className="text-[11px] px-2 py-0.5 font-mono hidden sm:flex items-center gap-2">
        {activeFile && (
          <span className="text-zinc-500 text-[10px] bg-zinc-800/80 border border-zinc-700/60 px-1.5 py-0.5 rounded font-mono">
            v{activeFile.version}
          </span>
        )}
        {emptyWorkspaceLabel ? (
          <span className="text-zinc-400">{t(emptyWorkspaceLabel)}</span>
        ) : writeOwner === 'COACH' ? (
          <span className="text-blue-400 font-semibold animate-pulse flex items-center gap-1">
            <Bot className="w-3.5 h-3.5" />
            {t("Pisze Trener AI")}{' '}</span>
        ) : writeOwner === 'STUDENT' ? (
          <div className="flex items-center gap-1.5">
            <span className="text-red-400 font-medium">{t("Tryb ucznia (Piszesz Ty)")}</span>
            <span className="text-zinc-600">·</span>
            {pendingPaths.includes(activePath) ? (
              <span className="text-amber-400 font-normal">{t("Zapis oczekuje na ACK")}</span>
            ) : isOffline ? (
              <span className="text-amber-400 font-normal">{t("Niezapisany draft (Offline)")}</span>
            ) : (
              <span className="text-emerald-400 font-normal">{t("Zapisano")}</span>
            )}
          </div>
        ) : (
          <span className="text-zinc-400">{isOffline ? t("Offline — lokalny draft") : t("Synchronizacja / Zapis niepotwierdzony")}</span>
        )}
      </div>
    </div>
  );
}

function ConflictBanner({fileConflict,activePath,onSelectTab,onResolveConflict}:
  Pick<EditorPanelProps,'activePath'|'onSelectTab'|'onResolveConflict'> & {fileConflict:FileConflict}) {
  return <>
    {fileConflict.path !== activePath && (
      <div role="status" className="flex flex-wrap items-center gap-2 border-b border-amber-500 bg-amber-950 px-4 py-2 text-xs text-amber-200">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <strong>{t("Konflikt synchronizacji:")}</strong>
        <button type="button" onClick={() => onSelectTab(fileConflict.path)} className="font-medium underline underline-offset-2">
          {t("Otwórz plik {0}", { 0: fileConflict.path })}
        </button>
      </div>
    )}
    {fileConflict.path === activePath && (
      <div className="bg-amber-950/95 border-b-2 border-amber-500 px-4 py-2 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-200 z-30 shadow-lg">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            <strong>{t("Konflikt synchronizacji:")}</strong> {fileConflict.diskDeleted ? t("Plik usunięto na dysku; lokalny draft zachowano. Zachowanie draftu odtworzy plik po Twojej decyzji.") : t("Plik na dysku uległ zmianie, ale posiadasz lokalny niepotwierdzony draft.")}
          </span>
        </div>
        <details className="w-full">
          <summary className="cursor-pointer">{t("Porównaj zachowane wersje")}</summary>
          <div className="grid sm:grid-cols-2 gap-2 mt-2">
            <label>{t("Draft lokalny")}<textarea aria-label={t("Draft lokalny konfliktu")} readOnly value={fileConflict.localDraftContent} className="w-full h-28 bg-zinc-900 text-zinc-100" /></label>
            <label>{t("Wersja z dysku")}<textarea aria-label={t("Wersja z dysku konfliktu")} readOnly value={fileConflict.diskContent} className="w-full h-28 bg-zinc-900 text-zinc-100" /></label>
          </div>
        </details>
        <div className="flex items-center gap-2">
          <button
            onClick={() => onResolveConflict('KEEP_LOCAL')}
            className="px-3 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border border-zinc-600 font-medium text-xs transition-colors"
          >
            {t("Zachowaj mój lokalny draft")}{' '}</button>
          <button
            onClick={() => onResolveConflict('LOAD_DISK')}
            className="px-3 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs shadow transition-colors"
          >
            {t("Załaduj wersję z dysku")}{' '}</button>
        </div>
      </div>
    )}
  </>;
}

function editorPlaceholder(file: ProjectFile | undefined, mounted: boolean) {
  if (!file) return t("Brak otwartego pliku. Wybierz plik z drzewa po lewej stronie.");
  if (mounted && file.loaded !== false) return null;
  if (file.loadError) return t("Nie można otworzyć pliku: {0}. Wybierz inny plik.",{0:problemText(file.loadError)});
  return file.loaded === false ? t("Wczytywanie pliku…") : t("Uruchamianie edytora…");
}

function editorDefaults(file: ProjectFile | undefined) {
  return {
    language: file ? languageForPath(file.path) : 'plaintext',
    content: file?.content ?? '',
    label: file && file.loaded !== false ? t("Edytor pliku {0}",{0:file.path}) : t("Edytor bez otwartego pliku"),
  };
}

function EditorProposal({activeProposal,onOpenChat,isBottomPanelVisible,activeBottomTab,onProposalResponse,focusEditor}:
  Pick<EditorPanelProps, 'activeProposal'|'onOpenChat'|'isBottomPanelVisible'|'activeBottomTab'|'onProposalResponse'> &
  {focusEditor:()=>void}) {
  const shouldShowFloatingProposal =
    activeProposal && (!isBottomPanelVisible || activeBottomTab !== 'chat');
  return <>
    {activeProposal && onOpenChat && <button type="button" onClick={onOpenChat}
      className="absolute bottom-2 left-2 z-40 rounded border border-purple-700 bg-purple-950 px-3 py-2 text-xs text-purple-200">{t('Otwórz czat')}</button>}
    {/* Floating Action Proposal (if bottom panel collapsed or not on Chat) */}
    {shouldShowFloatingProposal && (
      <div className="absolute bottom-4 right-4 max-w-md bg-zinc-900 border-2 border-purple-500 rounded-lg p-3 shadow-2xl z-30 animate-in fade-in slide-in-from-bottom-2 text-zinc-100">
        <div className="flex items-center gap-2 mb-1.5 text-purple-400 font-bold text-xs">
          <Bot className="w-4 h-4" />
          <span>{t("Szybka Decyzja Trenera")}</span>
        </div>
        <p className="text-xs text-zinc-200 mb-3">{activeProposal.questionText}</p>
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              onProposalResponse(activeProposal.id, true);
              focusEditor();
            }}
            className="px-3 py-1.5 rounded bg-purple-600 hover:bg-purple-500 text-white font-semibold text-xs shadow transition-all"
          >
            {activeProposal.yesLabel}
          </button>
          <button
            onClick={() => {
              onProposalResponse(activeProposal.id, false);
              focusEditor();
            }}
            className="px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs transition-all"
          >
            {activeProposal.noLabel}
          </button>
        </div>
      </div>
    )}
  </>;
}

export const EditorPanel: React.FC<EditorPanelProps> = ({
  emptyWorkspaceLabel,
  theme='darcula',
  contentFontSize=13,
  initialEditorViews,onEditorViewChange,
  projectId,
  languageBinding,
  files,
  openTabs,
  activePath,
  writeOwner,
  isOffline,
  pendingPaths = [],
  controlEpoch,
  fileConflict,
  activePointer,
  activeHintBubble,
  activeProposal,
  isBottomPanelVisible,
  onOpenChat,
  activeBottomTab,
  onSelectTab,
  onCloseTab,
  onContentChange,
  onDismissBubble,
  onBubblePosChange,
  onProposalResponse,
  onResolveConflict,
}) => {
  const durableViewCallback=useRef(onEditorViewChange);durableViewCallback.current=onEditorViewChange;
  const retiredModelsRef=useRef(new Set<monacoType.editor.ITextModel>());
  const [retiredDrafts,setRetiredDrafts]=useState<{path:string;content:string}[]>([]);
  const languageBridgeRef = useRef<MonacoLspBridge | null>(null);
  const editorRef = useRef<monacoType.editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const isApplyingCoachStepRef = useRef(false);
  const publishedModelVersions = useRef(new WeakMap<monacoType.editor.ITextModel, number>());
  const [editorGeneration, setEditorGeneration] = useState(0);
  const interventionModelsRef = useRef(new Map<monacoType.editor.ITextModel, string>());
  const decorationsRef = useRef<string[]>([]);
  const viewStatesRef = useRef<Map<string, monacoType.editor.ICodeEditorViewState | null>>(new Map());

  const contentContainerRef = useRef<HTMLDivElement>(null);
  const codeFont = "'JetBrains Mono', 'Fira Code', 'Consolas', monospace";
  const [codeRight, setCodeRight] = useState<number>();
  const [hintContainer, setHintContainer] = useState({ width: 0, height: 0 });
  const [protectedCode, setProtectedCode] = useState<HintRect | null>(null);

  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);

  const activeFile = files.find((f) => f.path === activePath);
  const placeholder = editorPlaceholder(activeFile, !!editorRef.current);
  const initial = editorDefaults(activeFile);
  const {liveHistory, changeHistory, canUndo, canRedo, syncEditorReadOnly, readOnly} = useEditorHistory({
    projectId, activePath, activeFile, writeOwner, isOffline, fileConflict, pendingEdit:pendingPaths.includes(activePath),
    editorRef, monacoRef, editorGeneration,
  });

  const modelUri = (monaco: Monaco, path: string) => monaco.Uri.parse(toModelUri(projectId,path));
  const pathForModel = (model: monacoType.editor.ITextModel | null, scope = projectId) => modelPath(model,scope);

  // Handle Monaco Editor mount
  const handleEditorMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    // The new instance starts locked until the pre-paint model/ownership effects run.
    disableNativeCompletionProviders(monaco);
    client.setBuiltinLanguageProvider(createBuiltinLanguageRegistry(monaco));
    editor.updateOptions({ ...SAFE_SUGGEST_OPTIONS, readOnly: true });
    // Monaco owns disposal. Never leave callbacks pointing at its disposed instance.
    editor.onDidDispose(() => {
      if (editorRef.current !== editor) return;
      editorRef.current = null; monacoRef.current = null;
      decorationsRef.current = [];
      setEditorGeneration(generation => generation + 1);
    });

    // Define custom themes or subtle decorations
    monaco.editor.defineTheme('paircoach-darcula', {
      base:'vs-dark', inherit:true,
      rules:[
        {token:'',foreground:'A9B7C6',background:'2B2B2B'},
        {token:'comment',foreground:'808080',fontStyle:'italic'},
        {token:'keyword',foreground:'CC7832'},
        {token:'string',foreground:'6A8759'},
        {token:'number',foreground:'6897BB'},
        {token:'type',foreground:'A9B7C6'},
        {token:'type.identifier',foreground:'A9B7C6'},
        {token:'identifier',foreground:'A9B7C6'},
        {token:'delimiter',foreground:'A9B7C6'},
        {token:'annotation',foreground:'BBB529'},
      ],
      colors:{
        'editor.background':'#2B2B2B','editor.foreground':'#A9B7C6',
        'editorLineNumber.foreground':'#808080','editorLineNumber.activeForeground':'#A9B7C6',
        'editor.selectionBackground':'#214283','editor.inactiveSelectionBackground':'#323232',
        'editor.lineHighlightBackground':'#323232','editorCursor.foreground':'#BBBBBB',
        'editorWidget.background':'#3C3F41','editorWidget.foreground':'#A9B7C6',
        'editorSuggestWidget.background':'#3C3F41','editorSuggestWidget.foreground':'#A9B7C6',
        'editorSuggestWidget.border':'#555555','editorHoverWidget.background':'#3C3F41',
        'editorHoverWidget.foreground':'#A9B7C6','editorGutter.background':'#2B2B2B',
      },
    });
    monaco.editor.defineTheme('paircoach-solarized-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: '', foreground: '839496', background: '002b36' },
        { token: 'comment', foreground: '586e75', fontStyle: 'italic' },
        { token: 'keyword', foreground: '859900' },
        { token: 'string', foreground: '2aa198' },
        { token: 'number', foreground: 'd33682' },
        { token: 'type', foreground: 'b58900' },
        { token: 'delimiter', foreground: '839496' },
        { token: 'operator', foreground: '859900' },
        { token: 'identifier', foreground: '839496' },
      ],
      colors: {
        'editor.background': '#002b36',
        'editor.foreground': '#839496',
        'editorLineNumber.foreground': '#586e75',
        'editorLineNumber.activeForeground': '#93a1a1',
        'editor.selectionBackground': '#285460',
        'editor.inactiveSelectionBackground': '#164550',
        'editor.lineHighlightBackground': '#073642',
        'editorCursor.foreground': '#93a1a1',
        'editorWidget.background': '#073642',
        'editorSuggestWidget.background': '#073642',
        'editorSuggestWidget.foreground':'#93a1a1','editorHoverWidget.background':'#073642','editorHoverWidget.foreground':'#93a1a1',
        'editorGutter.background': '#002b36',
        'editorBracketHighlight.foreground1': '#839496',
        'editorBracketHighlight.foreground2': '#839496',
        'editorBracketHighlight.foreground3': '#839496',
        'editorBracketHighlight.foreground4': '#839496',
        'editorBracketHighlight.foreground5': '#839496',
        'editorBracketHighlight.foreground6': '#839496',

      },
    });

    monaco.editor.defineTheme('paircoach-solarized-light', {
      base:'vs',inherit:true,
      rules:[
        {token:'',foreground:'657b83',background:'fdf6e3'},
        {token:'comment',foreground:'93a1a1',fontStyle:'italic'},
        {token:'keyword',foreground:'859900'},
        {token:'string',foreground:'2aa198'},
        {token:'number',foreground:'d33682'},
        {token:'type',foreground:'b58900'},
        {token:'delimiter',foreground:'657b83'},
        {token:'operator',foreground:'859900'},
        {token:'identifier',foreground:'657b83'},
      ],
      colors:{
        'editor.background':'#fdf6e3','editor.foreground':'#657b83',
        'editorLineNumber.foreground':'#93a1a1','editorLineNumber.activeForeground':'#586e75',
        'editor.selectionBackground':'#d8dfd4','editor.inactiveSelectionBackground':'#eee8d5',
        'editor.lineHighlightBackground':'#eee8d5','editorCursor.foreground':'#586e75',
        'editorWidget.background':'#eee8d5','editorWidget.foreground':'#586e75','editorSuggestWidget.background':'#eee8d5',
        'editorHoverWidget.background':'#eee8d5','editorHoverWidget.foreground':'#586e75',
        'editorSuggestWidget.foreground':'#586e75','editorSuggestWidget.border':'#c9c2b0',
        'editorGutter.background':'#fdf6e3',
      },
    });
    monaco.editor.defineTheme('paircoach-vampire', VAMPIRE_MONACO_THEME);
    monaco.editor.setTheme(monacoThemeName(theme));
    setEditorGeneration(generation => generation + 1);
  };

  useLayoutEffect(()=>{
    monacoRef.current?.editor.setTheme(monacoThemeName(theme));
  },[theme,editorGeneration]);

  // Switch before paint: never reveal an old project's model in a new workspace.
  // Switch models cleanly between tabs, preserving viewState & undo stack
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    if (!activeFile || activeFile.loaded === false) {
      const currentModel = editor.getModel();
      if (currentModel) {
        viewStatesRef.current.set(currentModel.uri.toString(), editor.saveViewState());
        editor.setModel(null);
      }
      editor.updateOptions({ readOnly: true });
      return;
    }

    const uri = modelUri(monaco, activeFile.path);
    let model = monaco.editor.getModel(uri);

    if(model && retiredModelsRef.current.has(model)) {
      // Same canonical path recreated/renamed back: do not resurrect retired bridge callbacks.
      // Keep recovery bytes visible before disposing the old undo lifetime. New URI has a fresh
      // public Monaco undo stack; ordinary tab switches never take this branch.
      const content=model.getValue();setRetiredDrafts(prev=>[...prev,{path:activeFile.path,content}]);
      client.retainModelTombstone(activeFile.path,content);
      retiredModelsRef.current.delete(model);if(editor.getModel()===model)editor.setModel(null);model.dispose();model=null;
    }
    if (!model) {
      model = monaco.editor.createModel(normalizeContent(activeFile.content), languageForPath(activeFile.path), uri);
      model.setEOL(monaco.editor.EndOfLineSequence.LF);
    } else {
      // Model exists; ensure language is correct
      monaco.editor.setModelLanguage(model, languageForPath(activeFile.path));
    }

    if (editor.getModel() !== model) {
      // Save view state of current model
      const currentModel = editor.getModel();
      if (currentModel) {
        const currentPath = currentModel.uri.toString();
        viewStatesRef.current.set(currentPath, editor.saveViewState());
      }

      isApplyingCoachStepRef.current = true;
      try { editor.setModel(model); } finally { isApplyingCoachStepRef.current = false; }

      // Restore view state if previously saved
      const savedState = viewStatesRef.current.get(uri.toString());
      if (savedState) {
        editor.restoreViewState(savedState);
      } else {
        const durable=initialEditorViews?.[activeFile.path];
        if(durable) {
          editor.setPosition(model.validatePosition(durable.position));
          editor.setSelection(model.validateRange(durable.selection));
          editor.setScrollPosition({scrollTop:durable.scrollTop,scrollLeft:durable.scrollLeft});
        }
      }
    }
  }, [projectId, activePath, editorGeneration, activeFile?.loaded]);

  // Observe the one real editor, not a second model/autosave path. Restoring occurs above
  // before these listeners attach, so default mount coordinates cannot overwrite saved views.
  useLayoutEffect(()=>{
    const editor=editorRef.current;if(!editor)return;
    const capture=()=>{
      const model=editor.getModel(),position=editor.getPosition(),selection=editor.getSelection();
      const path=pathForModel(model);
      if(!path||path!==activePath||!position||!selection)return;
      durableViewCallback.current?.(path,{position:{lineNumber:position.lineNumber,column:position.column},
        selection:{startLineNumber:selection.startLineNumber,startColumn:selection.startColumn,endLineNumber:selection.endLineNumber,endColumn:selection.endColumn},
        scrollTop:Math.min(1e8,Math.max(0,editor.getScrollTop())),scrollLeft:Math.min(1e8,Math.max(0,editor.getScrollLeft()))});
    };
    const listeners=[editor.onDidChangeCursorPosition(capture),editor.onDidChangeCursorSelection(capture),editor.onDidScrollChange(capture)];
    return()=>listeners.forEach(listener=>listener.dispose());
  },[projectId,activePath,editorGeneration,activeFile?.loaded]);

  // Closing/deleting retires old URI/lifetime. Rename deliberately creates a new model/undo
  // lifetime; preserve old view by authenticated FILE_OPERATION below, never reuse old callbacks.
  useLayoutEffect(() => {
    const monaco=monacoRef.current,editor=editorRef.current;if(!monaco||!editor)return;
    const live=new Set(files.filter(f=>f.kind==='FILE').map(f=>f.path));
    for(const model of monaco.editor.getModels()) {
      const path=pathForModel(model);if(!path)continue;
      if(retiredModelsRef.current.has(model))continue;
      if(live.has(path) && (openTabs.includes(path)||path===activePath))continue;
      if(model===editor.getModel()) {viewStatesRef.current.set(model.uri.toString(),editor.saveViewState());editor.setModel(null);}
      model.dispose();
    }
  },[projectId,files,openTabs,activePath,editorGeneration]);

  // Model ownership is scoped to the project, including detached retired lifetimes.
  // In-memory current drafts already belong to the sole LiveBackend recovery store.
  useLayoutEffect(()=>()=>{
    const monaco=monacoRef.current;if(!monaco)return;
    for(const model of monaco.editor.getModels()) {
      if(!pathForModel(model,projectId))continue;
      retiredModelsRef.current.delete(model);model.dispose();
    }
    viewStatesRef.current.clear();
  },[projectId]);

  // Binding lifecycle is per project/editor; no second model, socket or persistence path.
  useLayoutEffect(() => {
    const editor=editorRef.current,monaco=monacoRef.current;
    if (!editor || !monaco || !languageBinding || languageBinding.projectId!==projectId) return;
    const bridge=new MonacoLspBridge(monaco,editor,languageBinding);
    languageBridgeRef.current=bridge;
    return () => { if (languageBridgeRef.current===bridge) languageBridgeRef.current=null; bridge.dispose(); };
  }, [projectId, languageBinding, editorGeneration]);

  useLayoutEffect(() => languageBinding?.subscribe(event=>{
    if(event.type!=='FILE_OPERATION'||event.operation==='CREATE')return;
    const monaco=monacoRef.current,editor=editorRef.current;if(!monaco||!editor)return;
    const oldUri=modelUri(monaco,event.path),newUri=event.newPath?modelUri(monaco,event.newPath):null;
    const old=monaco.editor.getModel(oldUri);if(!old)return;
    retiredModelsRef.current.add(old);
    const view=old===editor.getModel()?editor.saveViewState():viewStatesRef.current.get(oldUri.toString());
    if(view && newUri)viewStatesRef.current.set(newUri.toString(),view);
    // Public Monaco cannot migrate an undo stack to a different URI. Keep the old model as a
    // detached recovery lifetime until authorized file list retirement, never publish it again.
  }),[projectId,languageBinding]);

  // A listener generation is bound to the actual Monaco model and authenticated connection.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    let scope: string | null = null;
    let model: monacoType.editor.ITextModel | null = null;
    let disposeObservation = () => {};
    const bind = () => {
      const nextScope = client.getEditorViewScope(), nextModel = editor.getModel();
      if (scope === nextScope && model === nextModel) return;
      const previousScope = scope, previousModel = model;
      disposeObservation(); scope = nextScope; model = nextModel;
      // A model disappearing/replacing is not permission to reuse its coordinates.
      if (previousModel && previousModel !== nextModel) client.clearEditorView(previousScope);
      const boundScope = scope;
      if (!boundScope) return;
      // Adapt only the legacy VIEW observer's URI shape; the actual model has ONE canonical URI.
      const observationModel = nextModel && pathForModel(nextModel) === activePath ? {
        uri:{scheme:'paircoach',authority:projectId,path:`/${activePath}`},
        getValue: () => nextModel.getValue(), isDisposed: () => nextModel.isDisposed(),
      } : null;
      const viewEditor = {
        getModel: () => editor.getModel()===nextModel ? observationModel : null,
        getPosition: () => editor.getPosition(), getSelection: () => editor.getSelection(),
        onDidChangeCursorPosition: editor.onDidChangeCursorPosition.bind(editor),
        onDidChangeCursorSelection: editor.onDidChangeCursorSelection.bind(editor),
        onDidChangeModelContent: editor.onDidChangeModelContent.bind(editor),
      };
      disposeObservation = observeMonacoViewP2(viewEditor, projectId, activePath,
        () => boundScope === client.getEditorViewScope(), view => client.updateEditorView(view));
    };
    const modelListener = editor.onDidChangeModel(bind);
    const unsubscribe = client.onStateChanged(bind);
    bind();
    return () => { disposeObservation(); modelListener.dispose(); unsubscribe(); client.clearEditorView(scope); };
  }, [projectId, activePath, editorGeneration]);

  // External/snapshot synchronization updates inactive models too. Ordinary ACK never calls setValue.
  useEffect(() => client.onFileUpdated((file) => {
    if (!file.isExternalOrSnapshot || !monacoRef.current) return;
    const model = monacoRef.current.editor.getModel(modelUri(monacoRef.current, file.path));
    // A recreate/rename-back file read belongs to the NEW lifetime. Never overwrite the
    // retired model's recoverable bytes before the layout phase archives and replaces it.
    if (model && !retiredModelsRef.current.has(model) && normalizeContent(model.getValue()) !== normalizeContent(file.content)) {
      const editor = editorRef.current;
      const view = file.historyAction && editor && editor.getModel() === model ? editor.saveViewState() : null;
      isApplyingCoachStepRef.current = true;
      try {
        const mutate=()=>model.setValue(normalizeContent(file.content));
        if (languageBridgeRef.current) languageBridgeRef.current.withMutationReason(model,'EXTERNAL_FILE_SYNC',mutate); else mutate();
        if (view) editor?.restoreViewState(view);
      } finally { isApplyingCoachStepRef.current = false; }
    }
  }), [projectId]);

  // Protocol 3.0 has no stepIndex/totalSteps. Close the whole intervention at STUDENT/veto.
  const closeInterventions = () => {
    interventionModelsRef.current.forEach((_, model) => { if (!model.isDisposed()) model.pushStackElement(); });
    interventionModelsRef.current.clear();
  };
  useEffect(() => {
    if (writeOwner !== 'COACH') closeInterventions();
  }, [writeOwner]);

  useEffect(() => client.onVetoExecuted(() => {
    closeInterventions();
    syncEditorReadOnly(client.getState());
  }), []);

  // Subscribe to Coach Step Edits directly on Monaco model
  useEffect(() => {
    const unsubStep = client.onCoachStep((step: CoachEditStep) => {
      const editor = editorRef.current;
      const monaco = monacoRef.current;
      if (!editor || !monaco) return;

      // Read synchronous client state, not the potentially stale React render's epoch.
      if (!client.canApplyStep(step)) return;
      const uri = modelUri(monaco, step.path);
      let model = monaco.editor.getModel(uri);
      if (!model) {
        const file = client.getState().files.find(f => f.path === step.path);
        if (!file || file.loaded === false) return;
        model = monaco.editor.createModel(normalizeContent(file.content), languageForPath(step.path), uri);
        model.setEOL(monaco.editor.EndOfLineSequence.LF);
      }
      if (editor.getModel() !== model) {
        const old = editor.getModel();
        if (old) viewStatesRef.current.set(old.uri.toString(), editor.saveViewState());
        isApplyingCoachStepRef.current = true;
        try { editor.setModel(model); } finally { isApplyingCoachStepRef.current = false; }
        const view = viewStatesRef.current.get(uri.toString()); if (view) editor.restoreViewState(view);
      }

      // Check if step intersects with user's current selection
      const currentSelection = editor.getSelection();
      const stepRange = new monaco.Range(
        step.range.startLine,
        step.range.startColumn,
        step.range.endLine,
        step.range.endColumn
      );

      if (currentSelection && !currentSelection.isEmpty()) {
        if (monaco.Range.intersectRanges(currentSelection, stepRange)) {
          // Clear outdated selection & show subtle note
          editor.setSelection(new monaco.Selection(step.range.endLine, 1, step.range.endLine, 1));
          setSelectionNotice(t("Trener AI zaktualizował czytany przez Ciebie fragment kodu."));
          setTimeout(() => setSelectionNotice(null), 3500);
        }
      }

      // Each touched Monaco model owns its own undo stack.
      if (interventionModelsRef.current.get(model) !== step.interventionId) {
        model.pushStackElement();
        interventionModelsRef.current.set(model, step.interventionId);
      }

      isApplyingCoachStepRef.current = true;
      try {
        const mutate = () => model.pushEditOperations(
          [],
          [
            {
              range: stepRange,
              text: step.text,
              forceMoveMarkers: true,
            },
          ],
          () => null
        );

        if (languageBridgeRef.current) languageBridgeRef.current.withMutationReason(model,'COACH_STEP_EDIT',mutate); else mutate();

        // A multiline insertion can land below the last visible line.
        const insertedEndLine = step.range.startLine + step.text.split('\n').length - 1;
        editor.revealLineInCenterIfOutsideViewport(insertedEndLine, monaco.editor.ScrollType.Immediate);

        // Only the actual Monaco mutation may acknowledge STEP_RENDERED. Never echo CODE_CHANGED.
        client.stepRendered(step, model.getValue());
      } finally {
        isApplyingCoachStepRef.current = false;
      }
    });

    return unsubStep;
  }, [projectId,editorGeneration]);

  // Transport events lock Monaco synchronously; React rerender is not the write barrier.
  useEffect(() => client.onStateChanged(state => {
    syncEditorReadOnly(state);
    if (state.writeOwner !== 'COACH') closeInterventions();
  }), []);

  // Apply the current ownership lock before the editor can become visible.
  // Handle readOnly property based on writeOwner
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    editor.updateOptions({ readOnly, domReadOnly: false });
  }, [readOnly, activePath, editorGeneration]);

  // Handle Coach Pointer highlighting
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;

    if (activePointer && activePointer.path === activePath && !activePointer.clear) {
      const newDecorations = [
        {
          range: new monaco.Range(
            activePointer.startLine,
            activePointer.startColumn || 1,
            activePointer.endLine,
            activePointer.endColumn || 100
          ),
          options: {
            isWholeLine: true,
            className: 'coach-pointer-line',
            glyphMarginClassName: 'coach-pointer-glyph rounded-full',
            hoverMessage: { value: t("**Wskaźnik Trenera AI**") },
          },
        },
      ];
      decorationsRef.current = editor.deltaDecorations(decorationsRef.current, newDecorations);
    } else {
      decorationsRef.current = editor.deltaDecorations(decorationsRef.current, []);
    }
  }, [activePointer, activePath, editorGeneration]);

  // Protect the whole active line/selection band (including wrapped lines), not only
  // a one-pixel caret. Selection, scroll and splitter/layout changes all invalidate it.
  useLayoutEffect(() => {
    const container = contentContainerRef.current;
    if (!container) return;
    const editor = editorRef.current;
    const update = () => {
      const bounds = container.getBoundingClientRect();
      setHintContainer(old => old.width === bounds.width && old.height === bounds.height ? old : { width: bounds.width, height: bounds.height });
      const selection = editor?.getSelection();
      const node = editor?.getDomNode();
      const model = editor?.getModel();
      if (!editor || !selection || !node || !model) { setProtectedCode(null); return; }
      if (activeHintBubble) {
        let right = 0;
        for (const visible of editor.getVisibleRanges()) {
          for (let lineNumber = visible.startLineNumber; lineNumber <= visible.endLineNumber; lineNumber++) {
            const column = model.getLineLastNonWhitespaceColumn(lineNumber);
            if (!column) continue;
            const end = editor.getScrolledVisiblePosition({ lineNumber, column });
            if (end) right = Math.max(right, end.left);
          }
        }
        setCodeRight(Math.ceil(node.getBoundingClientRect().left - bounds.left + right));
      }
      // Undo/delete can emit scroll/layout before Monaco reconciles the old
      // selection with the shorter model. Validate only the presentation range;
      // never change the actual selection, document or Undo history here.
      const range = model.validateRange(selection);
      const offset = node.getBoundingClientRect().top - bounds.top;
      const top = Math.max(0, offset + editor.getTopForLineNumber(range.startLineNumber) - editor.getScrollTop());
      const bottom = Math.min(bounds.height, offset + editor.getBottomForLineNumber(range.endLineNumber) - editor.getScrollTop());
      const next = bottom > top ? { left: 0, top, width: bounds.width, height: bottom - top } : null;
      setProtectedCode(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
    };
    const observer = new ResizeObserver(update); observer.observe(container);
    const disposables = editor ? [editor.onDidChangeCursorSelection(update), editor.onDidScrollChange(update), editor.onDidLayoutChange(update), editor.onDidChangeConfiguration(update), editor.onDidChangeModel(update), editor.onDidChangeModelContent(update)] : [];
    window.addEventListener('resize', update); update();
    return () => { observer.disconnect(); disposables.forEach(d => d.dispose()); window.removeEventListener('resize', update); };
  }, [editorGeneration, activePath, activeHintBubble, contentFontSize]);

  // Frame styling based on WriteOwner (4px solid)
  const getBorderColor = () => {
    if (writeOwner === 'STUDENT') return 'border-red-600'; // #ef4444
    if (writeOwner === 'COACH') return 'border-blue-500'; // #3b82f6
    return 'border-zinc-500'; // #6b7280 (syncing/offline)
  };


  return (
    <div className={`h-full flex flex-col bg-zinc-950 border-[4px] ${getBorderColor()} transition-colors duration-200 relative`}>
      {retiredDrafts.length>0 && <details className="shrink-0 max-h-32 overflow-auto border border-amber-700 bg-zinc-950 p-2 text-xs"><summary>{t("Odzyskane modele przed ponownym użyciem ścieżki (")}{retiredDrafts.length})</summary>{retiredDrafts.map((d,i)=><div key={i}><label htmlFor={`retired-${i}`}>{d.path} {' '}{t("— tylko kopia odzyskiwania; bez publikacji")}</label><textarea id={`retired-${i}`} readOnly value={d.content} className="w-full bg-zinc-900" /></div>)}</details>}
      <EditorTabs {...{openTabs,activePath,onSelectTab,onCloseTab,activeFile,emptyWorkspaceLabel,writeOwner,isOffline,
        pendingPaths,liveHistory,canUndo,canRedo,changeHistory}} />

      {fileConflict && <ConflictBanner {...{fileConflict,activePath,onSelectTab,onResolveConflict}} />}

      {/* Editor Body */}
      <div ref={contentContainerRef} data-testid="editor-content-container" className="flex-1 min-h-0 relative overflow-hidden flex flex-col">
        {activeHintBubble && activeHintBubble.path === activePath && hintContainer.width > 0 && hintContainer.height > 0 && (
          <HintBubble key={activeHintBubble.id} hint={activeHintBubble} container={hintContainer} codeRight={codeRight} fontSize={contentFontSize} fontFamily={codeFont} protectedCode={protectedCode} onDismiss={onDismissBubble} onPosition={onBubblePosChange} />
        )}
        {/* Keep one editor instance across loading/resnapshot/project-open transitions. */}
        <div className="flex-1 min-h-0" hidden={!editorRef.current || !activeFile || activeFile.loaded === false}>
          <Editor
            height="100%"
            defaultLanguage={initial.language}
            defaultValue={initial.content}
            theme={monacoThemeName(theme)}
            onMount={handleEditorMount}
            onChange={(newVal) => {
              if (isApplyingCoachStepRef.current || newVal === undefined) return;
              const model = editorRef.current?.getModel();
              if (!model) return;
              const version = model.getVersionId();
              if (publishedModelVersions.current.get(model) === version) return;
              const path = pathForModel(model, client.getState().scenario.id);
              if (!path) return;
              // Batched Monaco events can all report the same current text and model version.
              publishedModelVersions.current.set(model, version);
              onContentChange(path, normalizeContent(newVal));
            }}
            options={{
              ...SAFE_SUGGEST_OPTIONS,
              readOnly: !editorRef.current || readOnly,
              ariaLabel: initial.label,
              quickSuggestions: false,
              suggestOnTriggerCharacters: false,
              wordBasedSuggestions: 'off',
              minimap: { enabled: false },
              bracketPairColorization: { enabled: false },
              fontSize: contentFontSize,
              fontFamily: codeFont,
              fontLigatures: true,
              lineNumbers: 'on',
              scrollBeyondLastLine: false,
              automaticLayout: true,
              tabSize: 2,
              wordWrap: 'on',
              glyphMargin: true,
              cursorBlinking: writeOwner === 'COACH' ? 'solid' : 'blink',
              renderLineHighlight: 'line',
              overviewRulerBorder: false,
              hideCursorInOverviewRuler: true,
            }}
          />
        </div>
        {placeholder !== null && (
          <div className="h-full flex items-center justify-center text-zinc-500 text-sm">{placeholder}</div>
        )}

        {/* Selection intersection warning note */}
        {selectionNotice && (
          <div className="absolute top-2 left-1/2 -translate-x-1/2 bg-amber-950/90 border border-amber-600 text-amber-200 text-xs px-3 py-1.5 rounded shadow-lg flex items-center gap-2 animate-fade-in z-20">
            <Info className="w-4 h-4 text-amber-400" />
            <span>{problemText(selectionNotice)}</span>
          </div>
        )}

        <EditorProposal {...{activeProposal,onOpenChat,isBottomPanelVisible,activeBottomTab,onProposalResponse}}
          focusEditor={() => editorRef.current?.focus()} />
      </div>
    </div>
  );
};
