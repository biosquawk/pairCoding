import { getUiLocale, t, problemText, stateText, type UiLocale } from '../i18n';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { EditorChatSubmissionP2, type EditorChatSenderP2 } from '../services/editorChatP2';
import { RunResultNotice } from './RunResultNotice';
import React, { useEffect, useRef, useState } from 'react';
import {
  ActionProposal,
  ChatEntry,
  ExecutionRun,
  SessionReport,
} from '../types/paircoach';
import { SafeMarkdown } from './SafeMarkdown';
import { ReportHistory } from './ReportHistory';
import type { ReportHistorySource } from '../services/reportHistory';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileText,
  Maximize2,
  Minimize2,
  RefreshCw,
  Send,
  Terminal,
  User,
  XCircle,
} from 'lucide-react';

function formatChatTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const twoDigits = (value: number) => String(value).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} `
    + `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
}

interface SessionPanelProps {
  sidebar?: boolean;
  offerTaskEdit?: boolean;
  activeTab: 'task' | 'chat' | 'console' | 'report';
  taskContent: string;
  chatEntries: ChatEntry[];
  activeProposal: ActionProposal | null;
  activeRun: ExecutionRun | null;
  workspaceVersion?: number;
  report: SessionReport | null;
  reportHistorySource?: ReportHistorySource;
  reportHistoryScope?: string | null;
  height: number;
  isMaximized: boolean;
  isCollapsed: boolean;
  onSelectTab: (tab: 'task' | 'chat' | 'console' | 'report') => void;
  onSendMessage: EditorChatSenderP2;
  onProposalResponse: (proposalId: string, accept: boolean) => void;
  onRetryReport: () => void;
  onToggleCollapse: () => void;
  onToggleMaximize: () => void;
}

const ChatMessage = React.memo(function ChatMessage({ entry, locale, onProposalResponse }: {
  entry: ChatEntry;
  locale: UiLocale;
  onProposalResponse?: SessionPanelProps['onProposalResponse'];
}) {
  const isUser = entry.sender === 'STUDENT';
  const isSystem = entry.sender === 'SYSTEM';
  const sentAt = formatChatTimestamp(entry.timestamp);

  if (isSystem) {
    return (
      <div className="text-center my-2">
        <span className="text-[11px] px-3 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-zinc-400 inline-block max-w-xl">
          {entry.message}
        </span>
      </div>
    );
  }

  return (
    <div
      className={`flex items-start gap-2 max-w-2xl ${isUser ? 'ml-auto flex-row-reverse' : 'mr-auto'}`}
    >
      <div
        className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 mt-0.5 ${
          isUser ? 'bg-red-950 text-red-300 border border-red-700' : 'bg-blue-950 text-blue-300 border border-blue-700'
        }`}
      >
        {isUser ? <User className="w-3.5 h-3.5" /> : <Bot className="w-3.5 h-3.5" />}
      </div>

      <div
        className={`min-w-0 rounded-lg px-3 py-2 text-xs leading-relaxed ${
          isUser
            ? 'bg-zinc-800 text-zinc-100 border border-zinc-700'
            : 'bg-zinc-900 text-zinc-200 border border-zinc-800'
        }`}
      >
        <div className="font-semibold text-[10px] text-zinc-400 mb-0.5">
          {isUser ? t("Ty", {}, locale) : t("Trener AI", {}, locale)}
          {sentAt && <> <time dateTime={new Date(entry.timestamp).toISOString()}>({sentAt})</time></>}
        </div>
        <div className={`pc-message-content break-words [overflow-wrap:anywhere] ${isUser ? 'whitespace-pre-wrap' : ''}`}>
          {isUser ? entry.message : <SafeMarkdown content={entry.message} />}
        </div>
        {(entry.deliveryError !== undefined || entry.analysisError !== undefined) && (
          <p role="status" className="mt-1 break-words text-amber-300">
            {entry.deliveryError !== undefined ? t("Serwer odrzucił pytanie.") : t("Błąd odpowiedzi trenera.")}{' '}
            {problemText(entry.deliveryError ?? entry.analysisError)}
          </p>
        )}

        {/* Proposal in Chat card */}
        {entry.proposal && onProposalResponse && (
          <div className="mt-2.5 p-2.5 bg-purple-950/40 border border-purple-700/80 rounded-md">
            <div className="font-semibold text-purple-300 text-xs mb-1">
              {t("Wymagana szybka decyzja:")}{' '}</div>
            <div className="pc-message-content text-xs text-zinc-200 mb-2">{entry.proposal.questionText}</div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => onProposalResponse(entry.proposal!.id, true)}
                className="px-3 py-1 rounded bg-purple-600 hover:bg-purple-500 text-white font-medium text-xs shadow-sm transition-all"
              >
                {entry.proposal.yesLabel}
              </button>
              <button
                onClick={() => onProposalResponse(entry.proposal!.id, false)}
                className="px-3 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs transition-all"
              >
                {entry.proposal.noLabel}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

function ChatHistory({ chatEntries, activeProposal, onProposalResponse }:
    Pick<SessionPanelProps, 'chatEntries' | 'activeProposal' | 'onProposalResponse'>) {
  const bottom = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastScrollTop = useRef(0);
  const [unread, setUnread] = useState(false);
  const latest = chatEntries.at(-1);
  const locale = getUiLocale();

  const showLatest = () => {
    following.current = true;
    setUnread(false);
    bottom.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    if (!latest || latest.sender === 'STUDENT' || following.current) showLatest();
    else setUnread(true);
  }, [latest?.id, latest?.sender]);

  const trackReadingPosition = (event: React.UIEvent<HTMLDivElement>) => {
    const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
    // A downward frame of smooth scrolling can still be far from the bottom.
    // Only scrolling back up indicates that the reader left the latest answer.
    if (scrollHeight - scrollTop - clientHeight <= 32) following.current = true;
    else if (scrollTop < lastScrollTop.current) following.current = false;
    lastScrollTop.current = scrollTop;
    if (following.current && unread) setUnread(false);
  };

  return <>
    <div id="pc-chat-history" className="flex-1 overflow-y-auto p-3 space-y-3" onScroll={trackReadingPosition}>
      {chatEntries.map(entry => (
        <ChatMessage key={entry.id} entry={entry} locale={locale}
          onProposalResponse={activeProposal && activeProposal.id === entry.proposal?.id ? onProposalResponse : undefined} />
      ))}
      <div ref={bottom} />
    </div>
    {unread && (
      <button type="button" aria-controls="pc-chat-history" onClick={showLatest}
        className="shrink-0 py-1.5 text-xs text-blue-200 bg-blue-950 hover:bg-blue-900">
        {t('Przejdź do nowej wiadomości')} <span aria-hidden="true">↓</span>
      </button>
    )}
  </>;
}

type ChatPanelProps = Pick<SessionPanelProps, 'chatEntries' | 'activeProposal' | 'onProposalResponse' | 'onSendMessage' | 'offerTaskEdit'> &
  { visible: boolean; failedRun: boolean };

function ChatPanel({ visible, chatEntries, activeProposal, onProposalResponse, onSendMessage, offerTaskEdit, failedRun }: ChatPanelProps) {
  const [inputText, setInputText] = useState('');
  const composerRef=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{if(visible)composerRef.current?.focus();},[visible]);
  const inputRevisionRef = useRef(0);
  const submissionRef = useRef(new EditorChatSubmissionP2());
  const [isSending, setIsSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const missingTask = /^\/(?:zadanie|task)$/i.test(inputText.trim());
  const draft = (text: string) => {
    inputRevisionRef.current++;
    setInputText(text);
    setSendError(null);
    composerRef.current?.focus();
  };
  const handleSend = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (missingTask) return;
    void submissionRef.current.submit({ text: inputText, revision: inputRevisionRef.current,
      currentRevision: () => inputRevisionRef.current, send: onSendMessage,
      clear: () => setInputText(''), error: setSendError, busy: setIsSending });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
    }
  };

  if (!visible) return null;
  return <div className="h-full flex flex-col">
    <ChatHistory chatEntries={chatEntries} activeProposal={activeProposal} onProposalResponse={onProposalResponse} />
    {!inputText && !isSending && (offerTaskEdit || failedRun) && (
      <div className="flex flex-wrap gap-2 px-2 py-1 text-xs text-blue-200">
        {failedRun && <button type="button" className="hover:underline"
          onClick={() => draft(t('Wyjaśnij ostatni błąd w kontekście zadania. Daj mi jedną wskazówkę bez gotowego rozwiązania.'))}>
          {t('Wyjaśnij błąd')}</button>}
        {offerTaskEdit && <button type="button" className="hover:underline"
          onClick={() => draft(getUiLocale() === 'en' ? '/task ' : '/zadanie ')}>
          {t('Zmień zadanie')}</button>}
      </div>
    )}
    {missingTask && <p id="pc-task-request-help" className="px-2 py-1 text-xs text-zinc-300">
      {t('Dopisz, co chcesz przećwiczyć. Po wysłaniu trener może zmienić plik zadania.')}
    </p>}
    {sendError && <p role="alert" className="px-3 py-2 text-xs text-amber-300">{problemText(sendError)}</p>}
    <form aria-busy={isSending} onSubmit={handleSend} className="p-2 border-t border-zinc-800 bg-zinc-950 flex items-center gap-2">
      <textarea ref={composerRef} aria-label={t('Wiadomość do trenera')}
        aria-describedby={missingTask ? 'pc-task-request-help' : undefined}
        value={inputText}
        onChange={(e) => { inputRevisionRef.current++; setInputText(e.target.value); }}
        onKeyDown={handleKeyDown}
        placeholder={t("Napisz do Trenera AI... (Shift+Enter dla nowej linii, w pełni zgodne z dyktowaniem Win+H)")}
        rows={1}
        className="pc-message-content flex-1 min-w-0 bg-zinc-900 border border-zinc-800 rounded px-3 py-2 text-xs text-zinc-100 resize-none focus:outline-none focus:border-blue-500"
      />
      <button
        type="submit"
        disabled={isSending || !inputText.trim() || missingTask}
        className="p-2 bg-blue-600 hover:bg-blue-500 disabled:bg-zinc-800 disabled:text-zinc-600 text-white rounded transition-colors"
        title={t("Wyślij wiadomość")}
      >
        <Send className="w-3.5 h-3.5" />
      </button>
    </form>
  </div>;
}

export const SessionPanel: React.FC<SessionPanelProps> = ({
  sidebar=false,
  offerTaskEdit=false,
  workspaceVersion,
  activeTab,
  taskContent,
  chatEntries,
  activeProposal,
  activeRun,
  report,
  reportHistorySource,
  reportHistoryScope,
  height,
  isMaximized,
  isCollapsed,
  onSelectTab,
  onSendMessage,
  onProposalResponse,
  onRetryReport,
  onToggleCollapse,
  onToggleMaximize,
}) => {

  return (
    <div
      style={{ height: sidebar ? '100%' : isCollapsed ? '38px' : isMaximized ? '100%' : `min(${height}px, 45vh)` }}
      className="flex flex-col min-h-0 shrink-0 bg-zinc-950 border-t border-zinc-800 text-zinc-300 transition-all select-none relative"
    >
      {!sidebar && <PanelTabs activeTab={activeTab} activeRun={activeRun} report={report}
        isMaximized={isMaximized} isCollapsed={isCollapsed} onSelectTab={onSelectTab}
        onToggleCollapse={onToggleCollapse} onToggleMaximize={onToggleMaximize} />}

      {/* Panel Body (hidden if collapsed) */}
      {(sidebar || !isCollapsed) && (
        <div className="flex-1 min-h-0 overflow-hidden select-text">
          {/* TAB 1: Zadanie (Safe Markdown) */}
          {sidebar && activeTab === 'task' && (
            <div className="h-full overflow-y-auto p-4 max-w-4xl mx-auto">
              <SafeMarkdown content={taskContent} />
            </div>
          )}

          {/* TAB 2: Czat */}
          {sidebar && <ChatPanel visible={activeTab === 'chat'} chatEntries={chatEntries} activeProposal={activeProposal}
            onProposalResponse={onProposalResponse} onSendMessage={onSendMessage}
            offerTaskEdit={offerTaskEdit} failedRun={activeRun?.status === 'FAILED'} />}

          {activeTab === 'console' && <RunConsole activeRun={activeRun} workspaceVersion={workspaceVersion} />}

          {/* TAB 4: Raport */}
          {activeTab === 'report' && (
            <div className="h-full overflow-y-auto p-4 max-w-4xl mx-auto">
              <ReportHistory key={reportHistoryScope ?? 'offline'} scope={reportHistoryScope ?? null}
                source={reportHistorySource} currentReport={report} onRetryCurrent={onRetryReport} />
            </div>
          )}
        </div>
      )}
    </div>
  );
};

function PanelTabs({ activeTab, activeRun, report, isMaximized, isCollapsed, onSelectTab, onToggleCollapse, onToggleMaximize }:
    Pick<SessionPanelProps, 'activeTab' | 'activeRun' | 'report' | 'isMaximized' | 'isCollapsed' |
      'onSelectTab' | 'onToggleCollapse' | 'onToggleMaximize'>) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-1 bg-zinc-950 border-b border-zinc-800 px-3 py-1 select-none">
      {/* Tabs wrap before window controls can horizontally scroll the hidden panel. */}
      <div className="flex flex-wrap min-w-0 items-center gap-1">
        <button
          onClick={() => onSelectTab('console')}
          className={`flex items-center gap-1.5 px-3 py-1 text-xs rounded transition-all font-medium ${
            activeTab === 'console'
              ? 'bg-zinc-800 text-zinc-100 shadow-sm border border-zinc-700'
              : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
          }`}
        >
          <Terminal className="w-3.5 h-3.5 text-emerald-400" />
          <span>{t("Konsola")}</span>
          {activeRun && activeRun.status === 'RUNNING' && (
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse ml-1" />
          )}
        </button>

        <button
          onClick={() => onSelectTab('report')}
          className={`flex items-center gap-1.5 px-3 py-1 text-xs rounded transition-all font-medium ${
            activeTab === 'report'
              ? 'bg-zinc-800 text-zinc-100 shadow-sm border border-zinc-700'
              : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
          }`}
        >
          <span>{t("Raport")}</span>
          {report && report.status === 'READY' && (
            <span className="w-2 h-2 rounded-full bg-blue-500 ml-1" />
          )}
        </button>
      </div>

      {/* Window action buttons (Collapse / Maximize) */}
      <div className="flex shrink-0 items-center gap-1 ml-auto">
        <button
          onClick={onToggleMaximize}
          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200"
          title={isMaximized ? t("Przywróć normalną wysokość") : t("Maksymalizuj dolny panel")}
        >
          {isMaximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
        </button>
        <button
          onClick={onToggleCollapse}
          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200"
          title={isCollapsed ? t("Rozwiń panel") : t("Zwiń panel")}
        >
          {isCollapsed ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>
      </div>
    </div>
  );
}

function RunConsole({ activeRun, workspaceVersion }: Pick<SessionPanelProps, 'activeRun' | 'workspaceVersion'>) {
  const consoleBottomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    consoleBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeRun?.logs]);
  return (
    <div className="h-full flex flex-col font-mono text-xs bg-zinc-950">
      {/* Console Status Bar */}
      <div className="px-3 py-1.5 border-b border-zinc-900 bg-zinc-900/40 flex items-center justify-between text-[11px] text-zinc-400">
        <div className="flex items-center gap-2">
          <span>{t("Profil:")}{' '}<strong className="text-zinc-200">{activeRun?.profileName || t("Brak aktywnego procesu")}</strong></span>
          {activeRun && (
            <span
              className={`px-1.5 py-0.2 rounded font-semibold ${
                activeRun.status === 'RUNNING'
                  ? 'bg-blue-950 text-blue-300 border border-blue-800 animate-pulse'
                  : activeRun.status === 'SUCCEEDED'
                  ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                  : activeRun.status === 'FAILED'
                  ? 'bg-rose-950 text-rose-300 border border-rose-800'
                  : 'bg-zinc-800 text-zinc-400'
              }`}
            >
              {stateText(activeRun.status)}
            </span>
          )}
          {activeRun?.exitCode !== undefined && (
            <span>{t("Kod wyjścia:")} {activeRun.exitCode}</span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {activeRun?.testOutcome && (
            <span className="text-[10px]">
              {t("Testy:")}{' '}<strong className={activeRun.testOutcome === 'PASSED' ? 'text-emerald-400' : activeRun.testOutcome === 'FAILED' ? 'text-rose-400' : 'text-zinc-400'}>
                {stateText(activeRun.testOutcome)}
              </strong>
            </span>
          )}
          {activeRun?.workspaceChangedDuringRun && (
            <span className="text-amber-400 text-[10px]">{t("⚠️ Pliki zmienione w trakcie")}</span>
          )}
        </div>
      </div>

      <RunResultNotice run={activeRun} workspaceVersion={workspaceVersion} />
      {/* Logs Stream */}
      <div className="pc-message-content flex-1 overflow-y-auto p-3 space-y-1 text-zinc-300">
        {activeRun?.logs && activeRun.logs.length > 0 ? (
          activeRun.logs.map((log) => (
            <div
              key={log.id}
              className={`leading-relaxed whitespace-pre-wrap ${
                log.type === 'STDERR'
                  ? 'text-rose-400'
                  : log.type === 'SYSTEM'
                  ? 'text-cyan-400'
                  : 'text-zinc-300'
              }`}
            >
              {log.text}
            </div>
          ))
        ) : (
          <div className="text-zinc-600 italic py-4 text-center">
            {t("Brak danych wyjściowych konsoli. Kliknij \"Uruchom\" lub \"Uruchom testy\" na górnym pasku, aby uruchomić program.")}{' '}</div>
        )}
        <div ref={consoleBottomRef} />
      </div>
    </div>
  );
}
