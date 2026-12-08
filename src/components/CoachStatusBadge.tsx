import React, { useId, useState } from 'react';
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

export function coachFailureDetails(reason?: AiStatusReason, diagnostic?: Session['coachFailure'], locale?: 'pl' | 'en'): string {
  const fallback =
    reason === 'PROVIDER_UNAVAILABLE' ? 'Dostawca AI jest skonfigurowany, ale lokalna konfiguracja lub program jest niedostępny. Poproś operatora o sprawdzenie instalacji i ustawień dostawcy.' :
    reason === 'CONTEXT_UNAVAILABLE' ? 'Trener nie mógł odczytać bieżącego kontekstu. Poczekaj na synchronizację i zadaj nowe pytanie w czacie.' :
    reason === 'ANALYSIS_TIMEOUT' ? 'Analiza trenera przekroczyła limit czasu. Zadaj nowe pytanie; jeśli problem wraca, poproś operatora o sprawdzenie dostawcy.' :
    'Dostawca AI nie zwrócił prawidłowej odpowiedzi. Zadaj nowe pytanie; jeśli problem wraca, poproś operatora o sprawdzenie logowania i dostępności dostawcy.';
  if (!diagnostic) return t(fallback, {}, locale);
  const hint = diagnostic.code === 'COACH_CODEX_AUTH_REQUIRED'
    ? 'Zaloguj ponownie Codex CLI na serwerze poleceniem codex login i powtórz prośbę.'
    : diagnostic.code === 'COACH_CODEX_MODEL_UNAVAILABLE'
    ? 'Sprawdź identyfikator modelu w paircoach.config.json albo wybierz inny model trenera.'
    : diagnostic.code === 'COACH_CODEX_START_FAILED'
    ? 'Sprawdź instalację Codex CLI i ścieżkę PAIRCOACH_CODEX_EXE na serwerze.'
    : fallback;
  const status = diagnostic.exitCode === undefined ? '' : ' · ' + t('Kod wyjścia {0}', { 0: diagnostic.exitCode }, locale);
  return diagnostic.code + status + '\n' + t(hint, {}, locale);
}

/** Presentation only; the server still owns admission and write authority. */
export function coachStatusDetails(context: CoachStatusContext, ai: AiStatus, mode: CoachMode, timer: SessionStatus) {
  const blocking =
    context.leaseConflict ? 'Inna karta posiada dzierżawę sesji. Wróć do tamtej karty albo zamknij ją i połącz ponownie.' :
    context.offline ? 'Brak połączenia z sesją. Połącz ponownie z backendem i sprawdź aktywną kartę.' :
    !context.exerciseOpen ? 'Nie otwarto ćwiczenia. Wybierz ćwiczenie w otwartym projekcie.' :
    !context.consent ? 'Projekt nie ma zgody na AI. Otwórz ustawienia projektu, zaznacz zgodę na asystę trenera AI i wybierz „Zapisz Ustawienia”.' :
    ai === 'OFF' ? 'Nie skonfigurowano dostawcy AI. Poproś operatora o skonfigurowanie dostawcy na lokalnym serwerze.' : null;
  const failure = coachFailureDetails(context.reason, context.diagnostic);
  const unavailable = blocking || (ai === 'FAILED' ? failure : null);
  const engine = unavailable || (ai === 'THINKING' ?
    'AI analizuje bieżące zgłoszenie. Możesz dalej pisać i przełączyć fokus. Automatyczny zapis wymaga zgodnej wersji pliku i aktywnego edytora.' :
    'Silnik AI może przyjąć zgłoszenie. Zadaj pytanie w czacie, aby sprawdzić odpowiedź dostawcy.');
  const coach = unavailable ||
    (context.lifecycle === 'FINISHED' ? 'Sesja została zakończona. Otwórz nowe ćwiczenie, aby skorzystać z trenera.' :
    mode === 'MUTED_MANUAL' ? 'Trener jest ręcznie wyciszony. Użyj przycisku „Włącz trenera”.' :
    context.presence === 'HIDDEN' || mode === 'MUTED_WINDOW_HIDDEN' ? 'Trener czeka na widoczne okno. Wróć do karty ćwiczenia.' :
    timer === 'PAUSED' || timer === 'STOPPED' ? 'Zegar stoi. Trener odpowiada na jawne prośby w czacie i edytorze.' :
    mode === 'COOLDOWN_AFTER_VETO' ? 'Trener respektuje weto. Zadaj nowe pytanie, jeśli chcesz ponownie poprosić o pomoc.' :
    mode === 'INTERVENING' ? 'Trener pokazuje zmianę w edytorze. Poczekaj lub przerwij trenerowi, aby przejąć pisanie.' :
    mode === 'ACTIVE_WATCHING' ? 'Trener obserwuje aktywną sesję. Możesz zadać mu pytanie w czacie.' :
    'Trener nie ma aktywnej sesji w tej karcie. Wróć do aktywnej karty albo połącz ponownie.');
  return { engine: t(engine), coach: t(coach), off: !!blocking };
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
