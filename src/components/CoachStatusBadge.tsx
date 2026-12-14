import React, { useEffect, useId, useState } from 'react';
import type {ClientState} from '../services/liveTypes';
import { createPortal } from 'react-dom';
import { t } from '../i18n';
import type { AiStatusReason, Session } from '../shared/protocol';
import type { AiStatus, CoachMode, SessionStatus, WindowPresence } from '../types/paircoach';

export interface CoachStatusContext {
  consent: boolean;
  offline: boolean;
  leaseConflict?: boolean;
  exerciseOpen: boolean;
  reason?: AiStatusReason;
  diagnostic?: Session['coachFailure'];
  lifecycle?: Session['lifecycle'];
  presence: WindowPresence;
}

const failureMessages: Record<AiStatusReason, string> = {
  PROVIDER_UNAVAILABLE: 'Dostawca AI jest skonfigurowany, ale lokalna konfiguracja lub program jest niedostępny. Poproś operatora o sprawdzenie instalacji i ustawień dostawcy.',
  CONTEXT_UNAVAILABLE: 'Trener nie mógł odczytać bieżącego kontekstu. Poczekaj na synchronizację i zadaj nowe pytanie w czacie.',
  ANALYSIS_TIMEOUT: 'Analiza trenera przekroczyła limit czasu. Zadaj nowe pytanie; jeśli problem wraca, poproś operatora o sprawdzenie dostawcy.',
  PROVIDER_FAILURE: 'Dostawca AI nie zwrócił prawidłowej odpowiedzi. Zadaj nowe pytanie; jeśli problem wraca, poproś operatora o sprawdzenie logowania i dostępności dostawcy.',
};

const diagnosticHints: Partial<Record<NonNullable<Session['coachFailure']>['code'], string>> = {
  COACH_CODEX_AUTH_REQUIRED: 'Zaloguj ponownie Codex CLI na serwerze poleceniem codex login i powtórz prośbę.',
  COACH_CODEX_MODEL_UNAVAILABLE: 'Sprawdź identyfikator modelu w paircoach.config.json albo wybierz inny model trenera.',
  COACH_CODEX_START_FAILED: 'Sprawdź instalację Codex CLI i ścieżkę PAIRCOACH_CODEX_EXE na serwerze.',
  COACH_CODEX_CLEANUP_FAILED: 'Nie udało się zamknąć katalogu roboczego Codexa. Poproś operatora o sprawdzenie plików stanu i miejsca na dysku.',
};

export function coachFailureDetails(reason?: AiStatusReason, diagnostic?: Session['coachFailure'], locale?: 'pl' | 'en'): string {
  const fallback = failureMessages[reason ?? 'PROVIDER_FAILURE'];
  if (!diagnostic) return t(fallback, {}, locale);
  const hint = diagnosticHints[diagnostic.code] ?? fallback;
  const status = diagnostic.exitCode === undefined ? '' : ' · ' + t('Kod wyjścia {0}', { 0: diagnostic.exitCode }, locale);
  return diagnostic.code + status + '\n' + t(hint, {}, locale);
}

function blockingStatus(context: CoachStatusContext, ai: AiStatus) {
  if (context.leaseConflict) return 'Inna karta posiada dzierżawę sesji. Wróć do tamtej karty albo zamknij ją i połącz ponownie.';
  if (context.offline) return 'Brak połączenia z sesją. Połącz ponownie z backendem i sprawdź aktywną kartę.';
  if (!context.exerciseOpen) return 'Nie otwarto ćwiczenia. Wybierz ćwiczenie w otwartym projekcie.';
  if (context.lifecycle === 'FINISHED') return 'Sesja została zakończona. Otwórz nowe ćwiczenie, aby skorzystać z trenera.';
  if (!context.consent) return 'Projekt nie ma zgody na AI. Otwórz ustawienia projektu, zaznacz zgodę na asystę trenera AI i wybierz „Zapisz Ustawienia”.';
  if (ai === 'OFF') return 'Nie skonfigurowano dostawcy AI. Poproś operatora o skonfigurowanie dostawcy na lokalnym serwerze.';
}

const activeModeMessages: Partial<Record<CoachMode, string>> = {
  COOLDOWN_AFTER_VETO: 'Trener respektuje weto. Zadaj nowe pytanie, jeśli chcesz ponownie poprosić o pomoc.',
  INTERVENING: 'Trener pokazuje zmianę w edytorze. Poczekaj lub przerwij trenerowi, aby przejąć pisanie.',
  ACTIVE_WATCHING: 'Trener obserwuje wyniki testów lokalnie. Pytanie na czacie lub prośba w komentarzu uruchamia analizę modelu.',
};

function activeCoachStatus(context: CoachStatusContext, mode: CoachMode, timer: SessionStatus) {
  if (mode === 'MUTED_MANUAL') return 'Trener jest ręcznie wyciszony. Użyj przycisku „Włącz trenera”.';
  if (context.presence === 'HIDDEN' || mode === 'MUTED_WINDOW_HIDDEN') return 'Trener czeka na widoczne okno. Wróć do karty ćwiczenia.';
  if (timer === 'PAUSED' || timer === 'STOPPED') return 'Zegar stoi. Trener odpowiada na jawne prośby w czacie i edytorze.';
  return activeModeMessages[mode] ??
    'Trener nie ma aktywnej sesji w tej karcie. Wróć do aktywnej karty albo połącz ponownie.';
}

/** Presentation only; the server still owns admission and write authority. */
export function coachStatusDetails(context: CoachStatusContext, ai: AiStatus, mode: CoachMode, timer: SessionStatus) {
  const blocking = blockingStatus(context, ai);
  if (blocking) {
    const message = t(blocking);
    return { engine: message, coach: message, off: true };
  }
  if (ai === 'FAILED') {
    const message = coachFailureDetails(context.reason, context.diagnostic);
    return { engine: message, coach: message, off: false };
  }
  const engine = ai === 'THINKING'
    ? 'AI analizuje bieżące zgłoszenie. Możesz dalej pisać i przełączyć fokus. Automatyczny zapis wymaga zgodnej wersji pliku i aktywnego edytora.'
    : 'Silnik AI może przyjąć zgłoszenie. Zadaj pytanie w czacie, aby sprawdzić odpowiedź dostawcy.';
  return { engine: t(engine), coach: t(activeCoachStatus(context, mode, timer)), off: false };
}

/** Always visible above the editor, including when Chat and Task are closed. */
export function CoachNotice({state}: {state: ClientState}) {
  const waiting = state.isOffline ? 'SESSION' : state.aiStatus === 'THINKING' ? 'COACH' : null;
  const [expired, setExpired] = useState<typeof waiting>(null);
  useEffect(() => {
    setExpired(null);
    if (!waiting) return;
    // The server normally returns a specific diagnostic within 30 s. Cover a
    // stalled connection too, without resending the question or charging twice.
    const timer = setTimeout(() => setExpired(waiting), waiting === 'SESSION' ? 12000 : 35000);
    return () => clearTimeout(timer);
  }, [waiting]);
  const english = state.locale === 'en';
  let detail: string | undefined;
  if (waiting && expired === waiting) {
    detail = waiting === 'SESSION'
      ? 'SESSION_SYNC_TIMEOUT · ' + (english ? 'Session offline. Reconnect to check your saved work.' : 'Brak połączenia z sesją. Połącz ponownie i sprawdź zapis.')
      : 'COACH_RESPONSE_TIMEOUT · ' + (english ? 'No result after 35 s. Check the connection. No automatic retry.' : 'Brak wyniku po 35 s. Sprawdź połączenie. Nie ponowiono pytania.');
  } else if (!waiting && state.aiStatus === 'FAILED') {
    detail = (state.coachFailure ? '' : 'COACH_FAILED · ') + coachFailureDetails(state.aiStatusReason,state.coachFailure,state.locale);
  } else if (!waiting && state.connectionError?.startsWith('COACH_')) {
    detail = state.connectionError;
  }
  if (!detail) return null;
  return <div role="alert" className="shrink-0 border-b border-rose-700 bg-rose-950 px-3 py-2 text-xs text-rose-200 break-words">{detail}</div>;
}

export function CoachStatusBadge({ className, description, children }: {
  className: string; description?: string; children: React.ReactNode;
}) {
  const id = useId();
  const [position, setPosition] = useState<{top: number; left: number} | null>(null);
  const [focus, setFocus] = useState(false);
  const [hover, setHover] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  function locate(target: HTMLElement) {
    const rect = target.getBoundingClientRect();
    setPosition({top: rect.bottom, left: Math.max(8, Math.min(rect.left, window.innerWidth - 328))});
  }
  const visible = description && position && (focus || hover) && !dismissed;
  return <span className={className} tabIndex={description ? 0 : undefined} aria-describedby={description ? id : undefined}
    onFocus={e => { setFocus(true); setDismissed(false); locate(e.currentTarget); }}
    onBlur={() => setFocus(false)}
    onMouseEnter={e => { setHover(true); setDismissed(false); locate(e.currentTarget); }}
    onMouseLeave={() => setHover(false)}
    onKeyDown={e => { if (e.key === 'Escape') setDismissed(true); }}>
    {children}
    {description && !visible && <span id={id} role="tooltip" hidden>{description}</span>}
    {visible && createPortal(<span id={id} role="tooltip" style={position}
      className="fixed z-40 w-80 max-w-[calc(100vw-16px)] whitespace-pre-line rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 shadow-lg">{description}</span>, document.body)}
  </span>;
}
