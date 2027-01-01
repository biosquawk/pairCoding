import type { CoachConnectorsView } from '../shared/coach-connectors';
import { type UiTheme, uiThemeLabel } from '../shared/uiTheme';
import { t, problemText, stateText } from '../i18n';
import { coachModelTiers, isLegacyCoachModelTier, type CoachModelOption, type CoachModelTier } from '../shared/coachModel';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { CoachStatusBadge, coachStatusDetails, type CoachStatusContext } from './CoachStatusBadge';
import { TokenUsageMeter } from './TokenUsageMeter';
import {
  AiStatus,
  Capabilities,
  CoachMode,
  ExecutionStatus,
  SessionStatus,
  TaskMode,
  WriteOwner,
} from '../types/paircoach';
import {
  AlertTriangle,
  Bot,
  BrainCircuit,
  CheckCircle2,
  Clock,
  Code2,
  FileCheck,
  HelpCircle,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Wrench,
  XCircle,
  Sun,
  Moon,
} from 'lucide-react';

const watchingColor = 'bg-emerald-950 text-emerald-400 border-emerald-800';
const mutedColor = 'bg-zinc-800 text-zinc-400 border-zinc-700';
const coachModeBadges = {
  ACTIVE_WATCHING: { label: 'Obserwuje', color: watchingColor },
  INTERVENING: { label: 'Pokazuje w kodzie', color: 'bg-blue-950 text-blue-300 border-blue-600 animate-pulse' },
  COOLDOWN_AFTER_VETO: { label: 'Wstrzymany po wecie', color: 'bg-amber-950 text-amber-300 border-amber-800' },
  MUTED_WINDOW_HIDDEN: { label: 'Wyciszony (okno ukryte)', color: mutedColor },
  MUTED_MANUAL: { label: 'Wyciszony ręcznie', color: mutedColor },
  UNAVAILABLE: { label: 'Niedostępny', color: 'bg-zinc-900 text-zinc-500 border-zinc-800' },
} satisfies Record<CoachMode, {label: string; color: string}>;

function getCoachModeBadge(mode: CoachMode, status: AiStatus, timer: SessionStatus, context?: CoachStatusContext) {
  const ready = mode === 'UNAVAILABLE' && status === 'READY' && timer === 'STOPPED' && context?.lifecycle !== 'FINISHED';
  const badge = ready ? { label: 'Gotowy', color: watchingColor } : coachModeBadges[mode];
  return { label: t(badge.label), color: badge.color };
}

interface HeaderBarProps {
  /** Presentation only: an empty durable workspace has no source save to confirm. */
  emptyWorkspaceLabel?: string;
  locale?: 'pl'|'en'; onToggleLocale?:()=>void;
  theme?: UiTheme; onToggleTheme?:()=>void; onSelectVampire?:()=>void;
  contentFontSize?: number;
  onDecreaseContentFont?: () => void;
  onIncreaseContentFont?: () => void;
  writeOwner: WriteOwner;
  coachMode: CoachMode;
  aiStatus: AiStatus;
  coachStatusContext?: CoachStatusContext;
  onOpenCoachSettings?: () => void;
  onUnmuteCoach?: () => void;
  coachModelTier?: CoachModelTier;
  coachModelOptions?: CoachModelOption[];
  coachModelPending?: boolean;
  coachConnectors?: CoachConnectorsView;
  coachConnectorPending?: string;
  coachConnectorError?: boolean;
  onCoachConnector?: (id: string) => void;
  onCoachModelTier?: (tier: CoachModelTier) => void;
  tokenMeter?: Omit<React.ComponentProps<typeof TokenUsageMeter>, 'locale'>;
  sessionReady?: boolean;
  sessionStatus: SessionStatus;
  elapsedMs: number;
  limitMs: number;
  pauseOnHidden: boolean;
  taskMode: TaskMode;
  capabilities: Capabilities;
  executionStatus: ExecutionStatus;
  isDevSimulatorOpen: boolean;
  onEmergencyVeto: () => void;
  onStartTimer: () => void;
  onPauseTimer: () => void;
  onResumeTimer: () => void;
  onTogglePauseOnHidden: (val: boolean) => void;
  onRunMain: () => void;
  onRunTests: () => void;
  onStopExecution: () => void;
  onOpenFinishModal: (reason: 'COMPLETED' | 'ABANDONED') => void;
  onToggleDevSimulator: () => void;
}

type SessionTimerProps = Pick<HeaderBarProps, 'sessionStatus' | 'elapsedMs' | 'limitMs' | 'pauseOnHidden' |
  'onStartTimer' | 'onPauseTimer' | 'onResumeTimer' | 'onTogglePauseOnHidden'> & { finished: boolean; sessionReady: boolean };

function SessionTimer({sessionReady, sessionStatus, elapsedMs, limitMs, pauseOnHidden, finished,
    onStartTimer, onPauseTimer, onResumeTimer, onTogglePauseOnHidden}: SessionTimerProps) {
  // Format MM:SS
  const formatTime = (ms: number) => {
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  };
  const isOvertime = sessionStatus === 'OVERTIME';

  return (
    <div id="session-timer" className="flex shrink-0 items-center gap-2 bg-zinc-900/90 px-2 py-1 rounded-md border border-zinc-800">
      <Clock className={`w-4 h-4 ${isOvertime ? 'text-rose-400 animate-pulse' : 'text-zinc-400'}`} />
      <div className="flex flex-col">
        <span
          className={`font-mono text-sm font-bold tracking-wider ${
            isOvertime ? 'text-rose-400 animate-pulse' : sessionStatus === 'RUNNING' ? 'text-zinc-100' : 'text-zinc-400'
          }`}
        >
          {formatTime(elapsedMs)}
          <span className="text-[10px] text-zinc-500 font-normal ml-1">/ {formatTime(limitMs)}</span>
        </span>
        {isOvertime && (
          <span className="text-[9px] text-rose-400 font-semibold tracking-wide uppercase leading-none">
            {t("Po limicie")} (+{formatTime(elapsedMs - limitMs)})
          </span>
        )}
      </div>

      {!finished && <>
        <div className="flex items-center gap-1 ml-2">
          {sessionStatus === 'RUNNING' || sessionStatus === 'OVERTIME' ? (
            <button
              onClick={onPauseTimer}
              disabled={!sessionReady}
              className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 disabled:cursor-not-allowed disabled:opacity-50"
              title={t("Pauza czasu")}
            >
              <Pause className="w-3 h-3" />
            </button>
          ) : (
            <button
              onClick={sessionStatus === 'STOPPED' ? onStartTimer : onResumeTimer}
              disabled={!sessionReady}
              className="p-1 rounded bg-blue-900/80 hover:bg-blue-800 text-blue-200 disabled:cursor-not-allowed disabled:opacity-50"
              title={sessionStatus === 'PAUSED' ? t("Wznów czas") : t("Start sesji")}
            >
              <Play className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Pause on Hidden Checkbox */}
        <label
          className="hidden md:flex items-center gap-1.5 text-[11px] text-zinc-400 ml-2 pl-2 border-l border-zinc-800 cursor-pointer hover:text-zinc-300"
          title={t("Automatycznie wstrzymaj naliczanie czasu, gdy zminimalizujesz okno lub przejdziesz do innej karty")}
        >
          <input
            type="checkbox"
            checked={pauseOnHidden}
            disabled={!sessionReady}
            onChange={(e) => onTogglePauseOnHidden(e.target.checked)}
            className="rounded bg-zinc-950 border-zinc-700 text-blue-600 focus:ring-0 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          />
          <span>{t("Pauzuj przy ukryciu")}</span>
        </label>
      </>}
    </div>
  );
}

function ConnectorPicker({view, pending, failed, disabled, onSelect}: {
  view: CoachConnectorsView; pending?: string; failed?: boolean; disabled?: boolean; onSelect(id: string): void;
}) {
  const connecting = pending ?? view.pendingId;
  return <div className="flex items-center gap-2 text-[11px]">
    <select aria-label={t('Połączenie z modelem')} value={connecting ?? view.activeId ?? ''}
      disabled={disabled || !!connecting} aria-busy={!!connecting} onChange={event => onSelect(event.target.value)}
      className="rounded border border-zinc-800 bg-zinc-900 px-1 text-[11px] disabled:opacity-70">
      {!view.activeId && <option value="" disabled>{t('Wybierz połączenie')}</option>}
      {view.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select>
    {connecting && <span className="flex items-center gap-1.5 text-sky-300">
      <span role="progressbar" aria-label={t('Łączenie z modelem')} className="h-1 w-12 overflow-hidden rounded bg-sky-950">
        <span className="block h-full w-3/5 rounded bg-sky-400 motion-safe:animate-pulse" />
      </span>
      <span>{t('Łączenie…')}</span>
    </span>}
    {failed && !connecting && <span role="alert" className="text-rose-300">{t('Nie udało się zmienić połączenia. Sprawdź konfigurację i poświadczenia.')}</span>}
  </div>;
}

type CoachIndicatorsProps = Pick<HeaderBarProps, 'coachMode' | 'aiStatus' | 'sessionStatus' | 'locale' | 'coachStatusContext' |
  'onOpenCoachSettings' | 'onUnmuteCoach' | 'coachModelTier' | 'coachModelOptions' | 'coachModelPending' | 'onCoachModelTier'>;

function CoachIndicators({coachMode, aiStatus, sessionStatus, locale, coachStatusContext, onOpenCoachSettings,
    onUnmuteCoach, coachModelTier, coachModelOptions, coachModelPending, onCoachModelTier}: CoachIndicatorsProps) {
  const details = coachStatusContext && coachStatusDetails(coachStatusContext, aiStatus, coachMode, sessionStatus);
  const visibleAiStatus = details?.off ? 'OFF' : aiStatus;
  const models = coachModelOptions ?? coachModelTiers.map(id => ({id, label:id[0].toUpperCase()+id.slice(1)}));
  const visibleProfile = models.some(model => model.id === coachModelTier);
  const legacyProfile = isLegacyCoachModelTier(coachModelTier) && coachModelTier !== 'auto';
  const selectedModel = (!coachModelOptions || visibleProfile || legacyProfile ? coachModelTier : undefined) ?? models[0]?.id;
  const previousModel = selectedModel && !models.some(model => model.id === selectedModel);
  const coachBadge = details?.off ? { label: stateText('OFF'), color: 'bg-zinc-900 text-zinc-400 border-zinc-700' }
    : getCoachModeBadge(coachMode, aiStatus, sessionStatus, coachStatusContext);
  return <>
      <CoachStatusBadge description={details?.coach} className={`text-[11px] px-2 py-0.5 rounded border ${coachBadge.color} inline-flex items-center gap-1 focus-visible:outline focus-visible:outline-2`}>
        <BrainCircuit aria-hidden="true" className="w-3 h-3" />
        <span>{t("Trener:")}{' '}{coachBadge.label}</span>
      </CoachStatusBadge>
      <CoachStatusBadge description={details?.engine}
        className="text-[11px] px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-400 inline-flex items-center gap-1 focus-visible:outline focus-visible:outline-2">
        <Sparkles aria-hidden="true" className={`w-3 h-3 ${visibleAiStatus === 'THINKING' ? 'text-amber-400 animate-spin' : 'text-zinc-500'}`} />
        <span className="font-mono text-[10px]">AI: {stateText(visibleAiStatus)}</span>
        {visibleAiStatus === 'FAILED' && coachStatusContext?.diagnostic &&
          <span className="hidden max-w-36 truncate xl:inline">{coachStatusContext.diagnostic.code}</span>}
      </CoachStatusBadge>
      {onCoachModelTier && models.length > 0 && <select aria-label={t('Model trenera', {}, locale)}
        value={selectedModel} disabled={coachStatusContext?.offline || coachModelPending}
        onChange={event => onCoachModelTier(event.target.value)}
        className="rounded border border-zinc-800 bg-zinc-900 px-1 text-[11px]">
        {previousModel && <option value={selectedModel} disabled>{selectedModel}</option>}
        {models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
      </select>}
      {onOpenCoachSettings && <button type="button" onClick={onOpenCoachSettings}
        className="px-2 py-1 text-xs underline rounded focus-visible:outline focus-visible:outline-2">{t("Ustawienia AI")}</button>}
    {coachMode === 'MUTED_MANUAL' && onUnmuteCoach && <button type="button" onClick={onUnmuteCoach} disabled={coachStatusContext?.offline}
      className="px-2 py-1 text-xs underline rounded">{t("Włącz trenera")}</button>}
  </>;
}

type RunControlsProps = Pick<HeaderBarProps, 'capabilities' | 'executionStatus' | 'onRunMain' | 'onRunTests' | 'onStopExecution'>;

function RunControls({capabilities, executionStatus, onRunMain, onRunTests, onStopExecution}: RunControlsProps) {
  const isProcessRunning = ['RUNNING','QUEUED','STOPPING','PROCESS_STOP_UNCONFIRMED'].includes(executionStatus);
  return <>
    {/* Run Main Button */}
    <button
      onClick={onRunMain}
      disabled={!capabilities.canRunMain || isProcessRunning}
      title={capabilities.canRunMain ? t("Uruchom program główny (Run Main)") : problemText(capabilities.runMainReason) || t("Niedostępne")}
      className={`flex items-center gap-1 px-2.5 py-1 rounded text-xs font-semibold transition-all ${
        capabilities.canRunMain && !isProcessRunning
          ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border border-zinc-700'
          : 'bg-zinc-900/50 text-zinc-600 border border-zinc-800 cursor-not-allowed'
      }`}
    >
      <Play className="w-3 h-3 text-emerald-400 fill-emerald-400" />
      <span className="hidden sm:inline">{t("Uruchom")}</span>
    </button>

    {/* Run Tests Button */}
    <button
      onClick={onRunTests}
      disabled={!capabilities.canRunTests || isProcessRunning}
      title={capabilities.canRunTests ? t("Uruchom zestaw testów automatycznych") : problemText(capabilities.runTestsReason) || t("Brak profilu testów dla tego zadania")}
      className={`flex items-center gap-1 px-2.5 py-1 rounded text-xs font-semibold transition-all ${
        capabilities.canRunTests && !isProcessRunning
          ? 'bg-emerald-950 hover:bg-emerald-900 text-emerald-200 border border-emerald-700'
          : 'bg-zinc-900/50 text-zinc-600 border border-zinc-800 cursor-not-allowed'
      }`}
    >
      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
      <span>{t("Uruchom testy")}</span>
    </button>

    {/* Stop Process Button (only active during process execution) */}
    {isProcessRunning && (
      <button
        onClick={onStopExecution}
        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-semibold bg-rose-950 text-rose-300 border border-rose-700 hover:bg-rose-900 animate-pulse"
        title={t("Zatrzymaj trwające uruchomienie programu lub testów (odrębne od weta trenera)")}
      >
        <Square className="w-3 h-3 fill-rose-400 text-rose-400" />
        <span>{t("Zatrzymaj")}</span>
      </button>
    )}
  </>;
}

export const HeaderBar: React.FC<HeaderBarProps> = ({
  emptyWorkspaceLabel,
  theme='darcula',onToggleTheme,onSelectVampire,
  locale='pl',onToggleLocale,
  contentFontSize=13,onDecreaseContentFont,onIncreaseContentFont,
  writeOwner,
  coachMode,
  aiStatus,
  coachStatusContext, onOpenCoachSettings, onUnmuteCoach, coachModelTier, coachModelOptions, coachModelPending, onCoachModelTier, tokenMeter,
  coachConnectors, coachConnectorPending, coachConnectorError, onCoachConnector,
  sessionReady = true,
  sessionStatus,
  elapsedMs,
  limitMs,
  pauseOnHidden,
  taskMode,
  capabilities,
  executionStatus,
  isDevSimulatorOpen,
  onEmergencyVeto,
  onStartTimer,
  onPauseTimer,
  onResumeTimer,
  onTogglePauseOnHidden,
  onRunMain,
  onRunTests,
  onStopExecution,
  onOpenFinishModal,
  onToggleDevSimulator,
}) => {
  const isCoachWriting = writeOwner === 'COACH';


  return (
    <header aria-label={t("Pasek menu")} className="app-menu shrink-0 border-b border-zinc-800 select-none text-zinc-200">
      <div className="flex min-w-0 flex-wrap items-center whitespace-nowrap px-3 py-1.5 gap-x-2 gap-y-1">
          {/* Left Section: Brand & Write Owner Status */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2">
              <svg
                role="img"
                aria-label="PC"
                width="26" height="26" viewBox="0 0 26 26"
                className="shrink-0 rounded-md bg-zinc-800 border border-zinc-700 text-zinc-300"
                fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"
              >
                <path d="M5 19V7h4a3 3 0 0 1 0 6H5" />
                <path d="M21 8a5 5 0 0 0-3-1c-6 0-6 12 0 12a5 5 0 0 0 3-1" />
              </svg>

            </div>

            <div className="h-5 w-px bg-zinc-800 hidden md:block" />

            {/* Write Owner Indicator */}
            <div className="flex flex-wrap items-center gap-2">
              {emptyWorkspaceLabel ? (
                <div className="px-2.5 py-1 rounded-md text-xs font-semibold bg-zinc-800 text-zinc-400 border border-zinc-700">
                  {t(emptyWorkspaceLabel)}
                </div>
              ) : writeOwner === 'STUDENT' ? (
                <div
                  title={t("Masz potwierdzone prawo zapisu w edytorze")}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-red-950/80 text-red-300 border border-red-700 shadow-sm"
                >
                  <span className="w-2 h-2 rounded-full bg-red-500 animate-ping" />
                  <span>{t("Ty")}</span>
                </div>
              ) : writeOwner === 'COACH' ? (
                <div
                  title={t("Trener demonstruje kod — wciśnij dwukrotnie Escape, aby natychmiast przerwać")}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-950 text-blue-200 border border-blue-500 shadow-md animate-pulse"
                >
                  <Bot className="w-3.5 h-3.5 text-blue-400" />
                  <span>{t("Pisze trener")}</span>
                </div>
              ) : (
                <div
                  title={t("Synchronizacja lub brak połączenia z serwerem. Zmiany niepotwierdzone.")}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-zinc-800 text-zinc-400 border border-zinc-700"
                >
                  <span className="w-2 h-2 rounded-full bg-zinc-500" />
                  <span>{t("Synchronizacja / Zapis niepotwierdzony")}</span>
                </div>
              )}

              <CoachIndicators locale={locale} coachMode={coachMode} aiStatus={aiStatus} sessionStatus={sessionStatus}
                coachStatusContext={coachStatusContext} onOpenCoachSettings={onOpenCoachSettings} onUnmuteCoach={onUnmuteCoach}
                coachModelTier={coachModelTier} coachModelOptions={coachModelOptions} coachModelPending={coachModelPending} onCoachModelTier={onCoachModelTier} />
            </div>

            {coachConnectors && onCoachConnector && <ConnectorPicker view={coachConnectors} pending={coachConnectorPending}
              failed={coachConnectorError} disabled={coachStatusContext?.offline || coachModelPending} onSelect={onCoachConnector} />}

            {/* Emergency Veto Button */}
            <button
              onClick={onEmergencyVeto}
              aria-label={t("Przerwij trenerowi")}
              className={`flex items-center gap-1.5 px-3 py-1 rounded text-xs font-bold transition-all shadow-sm ${
                isCoachWriting
                  ? 'bg-red-600 hover:bg-red-700 text-white ring-2 ring-red-400 ring-offset-1 ring-offset-zinc-950 animate-bounce'
                  : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-700 hover:border-zinc-500'
              }`}
              title={t("Przerwij pisanie trenerowi natychmiast (działa identycznie jak 2× Escape)")}
            >
              <ShieldAlert className="w-3.5 h-3.5 text-red-400" />
              <span>?</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Task Mode Badge */}
            <div
              title={t("Tryb zadania: {0}",{0: stateText(taskMode)})}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-[11px] text-zinc-300"
            >
              {taskMode === 'IMPLEMENTATION' ? <Code2 className="w-3 h-3 text-cyan-400" /> : <FileCheck className="w-3 h-3 text-amber-400" />}
              <span className="font-medium">{t(taskMode === 'IMPLEMENTATION' ? "Implementacja" : "Przegląd kodu")}</span>
            </div>

            <RunControls capabilities={capabilities} executionStatus={executionStatus} onRunMain={onRunMain}
              onRunTests={onRunTests} onStopExecution={onStopExecution} />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Finish & Abandon Buttons */}
            <div className="flex items-center gap-1 border-l border-zinc-800 pl-2">
              <button
                onClick={() => onOpenFinishModal('COMPLETED')}
                disabled={!sessionReady}
                className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-all disabled:cursor-not-allowed disabled:opacity-50"
                title={t("Zakończ próbę i wygeneruj raport z oceny")}
              >
                <span>{t("🏁 Zakończ")}</span>
              </button>

              <button
                onClick={() => onOpenFinishModal('ABANDONED')}
                disabled={!sessionReady}
                className="px-2 py-1 rounded text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-all disabled:cursor-not-allowed disabled:opacity-50"
                title={t("Porzuć bieżącą próbę")}
              >
                {t("Porzuć")}{' '}</button>
            </div>

            {/* Dev Simulator Toggle */}
            <button
              onClick={onToggleDevSimulator}
              className={`p-1.5 rounded text-xs border transition-all ${
                isDevSimulatorOpen
                  ? 'bg-amber-950 text-amber-300 border-amber-700'
                  : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200 border-zinc-800 hover:border-zinc-700'
              }`}
              title={t("Przełącz pasek narzędzi deweloperskich (symulator zdarzeń serwera)")}
            >
              <Wrench className="w-3.5 h-3.5" />
            </button>
          </div>
        <div className="flex flex-wrap items-center gap-2">
          {onToggleTheme && <button type="button" aria-label={t('Zmień motyw')} title={t('Zmień motyw')+': '+uiThemeLabel(theme)} onClick={onToggleTheme}
            className="pc-theme-control shrink-0 flex items-center gap-1 p-1 rounded-full border border-zinc-700 bg-zinc-900">
            {theme==='light'?<Sun className="w-5 h-5 p-0.5"/>:<Moon className="w-5 h-5 p-0.5"/>}
            <span className="text-[10px]">{uiThemeLabel(theme)}</span>
          </button>}
          {onSelectVampire && <button type="button" aria-label={t('Motyw Vampire')} title={t('Motyw Vampire')}
            aria-pressed={theme==='vampire'} onClick={onSelectVampire}
            className={`pc-theme-control shrink-0 flex items-center gap-1 p-1 rounded-full border ${theme==='vampire'?'border-red-400 bg-red-950 text-red-200':'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'}`}>
            {/* Inline vector: vampire face, pointed collar and fangs, not an external font/image dependency. */}
            <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 9V6a7 7 0 0 1 14 0v3l-3-4-4 3-4-3-3 4Z" fill="currentColor" />
              <path d="M6 9v3a6 6 0 0 0 12 0V9M8 11h1m6 0h1M9 14h6l-1 3-1-2h-2l-1 2-1-3ZM8 18l-5-3 3 7h12l3-7-5 3" />
            </svg>
            <span className="text-[10px]">Vampire</span>
          </button>}
          <div role="group" aria-label={t("Rozmiar czcionki treści")} className="flex shrink-0 gap-1">
            <button type="button" aria-label={t("Zmniejsz czcionkę treści")}
              title={t("Zmniejsz czcionkę treści (obecnie {0} px w edytorze)",{0: contentFontSize})}
              disabled={!onDecreaseContentFont || contentFontSize<=10} onClick={onDecreaseContentFont}
              className="px-2 py-1 text-xs font-semibold rounded border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed">A-</button>
            <button type="button" aria-label={t("Zwiększ czcionkę treści")}
              title={t("Zwiększ czcionkę treści (obecnie {0} px w edytorze)",{0: contentFontSize})}
              disabled={!onIncreaseContentFont || contentFontSize>=30} onClick={onIncreaseContentFont}
              className="px-2 py-1 text-xs font-semibold rounded border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed">A+</button>
          </div>
          {onToggleLocale && <button type="button" onClick={onToggleLocale} aria-label={t('Język interfejsu i trenera')+': '+locale.toUpperCase()}
            title={t('Zmień język')} className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs">
            <span aria-hidden="true">{locale==='pl'?'🇵🇱':'🇺🇸'}</span> {locale.toUpperCase()}
          </button>}
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          {tokenMeter && <TokenUsageMeter {...tokenMeter} locale={locale} />}
          <SessionTimer sessionReady={sessionReady} sessionStatus={sessionStatus} elapsedMs={elapsedMs} limitMs={limitMs}
            pauseOnHidden={pauseOnHidden} finished={coachStatusContext?.lifecycle === 'FINISHED'}
            onStartTimer={onStartTimer} onPauseTimer={onPauseTimer} onResumeTimer={onResumeTimer}
            onTogglePauseOnHidden={onTogglePauseOnHidden} />
        </div>

      </div>
    </header>
  );
};
