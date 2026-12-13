import { memo, useId, useMemo } from 'react';
import { estimateTokenCredits, type TokenCounts, type TokenUsageReason, type TokenUsageTotals, type TokenUsageView } from '../shared/token-usage';
import { t } from '../i18n';

const reasons: Record<TokenUsageReason, [string, string]> = {
  CHAT: ['Czat', 'Chat'], EDITOR: ['Prośba w edytorze', 'Editor request'],
  EDIT: ['Analiza po zapisie', 'Analysis after save'], HISTORY: ['Odczyt historii', 'History lookup'],
  RUN: ['Wynik uruchomienia', 'Run result'], START: ['Start treningu', 'Training start'],
  OVERTIME: ['Przekroczenie czasu', 'Time limit'], REPORT: ['Raport', 'Report'], REPORT_RETRY: ['Ponowienie raportu', 'Report retry'],
};

function freshInputFromCounts({ inputTokens, cachedInputTokens }: Pick<TokenCounts, 'inputTokens' | 'cachedInputTokens'>): number | null {
  if (inputTokens === null || cachedInputTokens === null) return null;
  return Math.max(0, inputTokens - cachedInputTokens);
}

function measuredFreshInput(totals: TokenUsageTotals): number | null {
  if (totals.freshInputTokens !== undefined) return totals.freshInputTokens;
  if (totals.missingCacheCalls) return null;
  return freshInputFromCounts(totals.observedSubtotal ?? totals);
}

function usageIncomplete(totals: TokenUsageTotals, storageError: boolean): boolean {
  return storageError || totals.pending > 0 || totals.unmeasured > 0;
}

function freshInputIncomplete(totals: TokenUsageTotals, storageError: boolean): boolean {
  return usageIncomplete(totals, storageError) || !!totals.missingCacheCalls ||
    totals.inputTokens === null || totals.cachedInputTokens === null;
}

type SessionReading = Pick<TokenUsageView, 'measurementId'|'session'|'storageError'>;

function sessionTokenCounts(usage: SessionReading | undefined, emptyProject: boolean) {
  if (!usage) {
    const count = emptyProject ? 0 : null;
    return { fresh: count, cached: count, lowerBound: false };
  }
  return measuredTokenCounts(usage);
}

function measuredTokenCounts({session, storageError}: SessionReading) {
  const freshInput = measuredFreshInput(session);
  const subtotal = session.observedSubtotal;
  const output = subtotal?.outputTokens ?? session.outputTokens ?? 0;
  return {
    fresh: (freshInput ?? 0) + output,
    cached: subtotal?.cachedInputTokens ?? session.cachedInputTokens ?? 0,
    lowerBound: freshInputIncomplete(session, storageError) || freshInput === null || session.outputTokens === null,
  };
}

function newGaps(first: TokenUsageTotals, latest: TokenUsageTotals, field: 'missingCreditCalls'|'missingCacheCalls') {
  // Pending calls count as missing before they settle. A new gap can replace an old one.
  return (latest[field] ?? 0) > Math.max(0, (first[field] ?? 0) - first.pending);
}

function creditIncrease(first: TokenUsageTotals, latest: TokenUsageTotals) {
  if (latest.estimatedCredits === undefined || first.estimatedCredits === undefined ||
      latest.estimatedCredits < first.estimatedCredits) return;
  return latest.estimatedCredits - first.estimatedCredits;
}

function partialIncrease(first: TokenUsageTotals, latest: TokenUsageTotals, lowerBound: boolean) {
  // An old missing receipt belongs to both readings. Only new gaps make the increase incomplete.
  return latest.pending > 0 || latest.unmeasured > first.unmeasured || newGaps(first, latest, 'missingCacheCalls') ||
    (lowerBound && (!latest.observedSubtotal || latest.freshInputTokens === undefined));
}

function openingIncrease(usage: TokenUsageView, atOpen: SessionReading) {
  const before = measuredTokenCounts(atOpen);
  const now = measuredTokenCounts(usage);
  const fresh = now.fresh - before.fresh;
  const cached = now.cached - before.cached;
  const calls = usage.session.calls - atOpen.session.calls;
  if (fresh < 0 || cached < 0 || calls < 0) return;
  return {fresh, cached, calls, lowerBound: now.lowerBound};
}

function sinceOpening(usage?: TokenUsageView, atOpen?: SessionReading) {
  if (!usage || !atOpen || usage.measurementId !== atOpen.measurementId) return;
  const delta = openingIncrease(usage, atOpen);
  if (!delta) return;
  const first = atOpen.session;
  const latest = usage.session;
  const incomplete = usage.storageError || atOpen.storageError || partialIncrease(first, latest, delta.lowerBound);
  return { ...delta, incomplete, pendingAtOpen:first.pending,
    credits:creditIncrease(first, latest), partialCredits:incomplete || newGaps(first, latest, 'missingCreditCalls') };
}

function pendingReason(usage: TokenUsageView | undefined, offline: boolean) {
  // Recent calls span the project. Only attribute them when all pending calls are in this session.
  if (offline || !usage || usage.project.pending !== usage.session.pending) return;
  return usage.recent.find(call => call.status === 'PENDING')?.reason;
}

function displayFormats(locale: 'pl' | 'en') {
  const tag = locale === 'pl' ? 'pl-PL' : 'en-US';
  return {
    number: new Intl.NumberFormat(tag),
    compact: new Intl.NumberFormat(tag, {notation: 'compact', maximumFractionDigits: 1}),
    credits: new Intl.NumberFormat(tag, {maximumFractionDigits: 4}),
    time: new Intl.DateTimeFormat(tag, {dateStyle: 'short', timeStyle: 'medium'}),
  };
}

function callUsage(counts: TokenCounts) {
  const input = freshInputFromCounts(counts);
  const output = counts.outputTokens;
  const fresh = input === null && output === null ? null : (input ?? 0) + (output ?? 0);
  return {fresh, lowerBound: input === null || output === null, cached: counts.cachedInputTokens};
}

export const TokenUsageMeter = memo(function TokenUsageMeter({ usage, atOpen, locale, projectName, exerciseOpen, offline, receivedAt }: {
  atOpen?: SessionReading;
  usage?: TokenUsageView; locale: 'pl' | 'en'; projectName?: string; exerciseOpen: boolean; offline: boolean; receivedAt?: number;
}) {
  const panel = useId();
  const text = (pl: string, en: string) => locale === 'pl' ? pl : en;
  const {number, compact, credits, time} = useMemo(() => displayFormats(locale), [locale]);
  const format = (count: number | null, lowerBound = false) => count === null ? '—' : (lowerBound ? '≥ ' : '') + number.format(count);
  const label = text('Tokeny sesji', 'Session tokens');
  const delta = sinceOpening(usage, atOpen);
  const opened = delta && text('Od otwarcia', 'Since opening') + ' · ' + format(delta.fresh, delta.incomplete) +
    ' ' + t('świeże + wyjście', {}, locale) + ' · ' + format(delta.cached, delta.incomplete) + ' ' + text('cache','cached');
  const pending = usage?.session.pending ?? 0;
  const missing = usage?.session.unmeasured ?? 0;
  const { lowerBound, cached, fresh } = sessionTokenCounts(usage, !!projectName && !exerciseOpen && !offline);
  const creditLabel = t('Szacowane kredyty', {}, locale);
  const caption = (f: Intl.NumberFormat) => {
    const show = (count: number | null) => count === null ? '—' : (lowerBound ? '≥ ' : '') + f.format(count);
    return show(fresh) + ' ' + t('świeże + wyjście', {}, locale) + ' · ' + show(cached) + ' ' + text('cache', 'cached');
  };
  const callLabel = (reason: TokenUsageReason) => text(...reasons[reason]);
  const inFlight = pendingReason(usage, offline);
  const inProgress = text('W toku', 'In progress') + (inFlight ? ' · ' + callLabel(inFlight) : '');
  const lastReading = offline && !!usage;
  const status = lastReading ? text('Ostatni odczyt', 'Last reading') : pending > 0 ? inProgress : '';
  const unmeasured = missing ? format(missing)+' '+text('bez pomiaru w sesji', 'unmeasured in session') : '';
  function callDetails(counts: TokenCounts) {
    const reading = callUsage(counts);
    return <>
      <p>{format(reading.fresh, reading.lowerBound)} {t('świeże + wyjście', {}, locale)} · {format(reading.cached)} {text('cache','cached')}</p>
      <p className="text-zinc-400">{text('Razem','Total')} {format(counts.totalTokens)} · {breakdown(counts)}</p>
    </>;
  }
  function breakdown(counts: TokenCounts, uncached = freshInputFromCounts(counts), partialFreshInput = false) {
    return text('Wejście', 'Input')+' '+format(counts.inputTokens)+' · '+text('z cache', 'cached')+' '+format(counts.cachedInputTokens)+
      ' · '+t('świeże wejście', {}, locale)+' '+format(uncached, partialFreshInput)+' · '+text('wyjście', 'output')+' '+format(counts.outputTokens)+
      ' · '+text('w tym rozumowanie', 'including reasoning')+' '+format(counts.reasoningTokens ?? null);
  }
  function openingDetails() {
    if (!delta) return null;
    return <div>
      <h3 className="font-semibold">{opened}</h3>
      <p>{format(delta.calls)} {text('nowych wywołań', 'new calls')}</p>
      {delta.credits !== undefined && <p>{creditLabel}{' '}{delta.partialCredits && '≥ '}{credits.format(delta.credits)}</p>}
      {delta.pendingAtOpen > 0 && <p>{text(
        'Przyrost może obejmować odpowiedzi na pytania wysłane przed otwarciem tej karty.',
        'This increase may include calls already in progress when the tab opened.')}</p>}
      <p className="text-zinc-400">{text('Przyrost licznika w tej karcie od otwarcia ćwiczenia lub odświeżenia strony.',
        'Counter increase in this tab since opening the exercise or reloading the page.')}</p>
    </div>;
  }
  function renderDetails() {
    return <section id={panel} popover="auto" aria-label={label}
      className="fixed top-12 right-3 bottom-auto left-auto m-0 w-96 max-w-[calc(100vw-1.5rem)] max-h-[75vh] overflow-y-auto whitespace-normal rounded-md border border-zinc-700 bg-zinc-950 p-3 text-xs text-zinc-100 shadow-xl">
      {projectName && <h2 className="font-semibold break-words">{projectName}</h2>}
      {usage && <p className="text-zinc-400">{text('Pomiar od', 'Tracking since')} {time.format(new Date(usage.startedAt))}</p>}
      {!usage && (exerciseOpen || !projectName) && !offline && <p className="text-zinc-400">
        {exerciseOpen ? text('Brak danych pomiarowych dla tej sesji.', 'Usage is unavailable for this session.') :
          text('Otwórz projekt, aby zobaczyć pomiar.', 'Open a project to see usage.')}
      </p>}
      {(offline || usage?.storageError) && <p className="my-1 text-amber-300">
        {usage?.storageError ? text('Błąd zapisu pomiaru. Suma może być niepełna.', 'Usage storage error. The total may be incomplete.') :
          text('Brak połączenia. Ostatnia synchronizacja', 'Disconnected. Last synced')+' '+(receivedAt ? time.format(receivedAt) : '—')}
      </p>}
      {usage && <div className="mt-2 space-y-3">
        {openingDetails()}
        {([[text('Ta sesja','This session'),usage.session],[text('Ten projekt od początku pomiaru','This project since tracking began'),usage.project]] as const).map(([title, total])=>{
          const incomplete = usageIncomplete(total, usage.storageError);
          return <div key={title}>
            <h3 className="font-semibold">{title} · {incomplete ? '≥ ' : ''}{format(total.totalTokens)}</h3>
            <p>{format(total.calls)} {text('wywołań', 'calls')} · {format(total.pending)} {text('w toku', 'in progress')} · {format(total.unmeasured)} {text('bez pomiaru', 'unmeasured')}</p>
            <p className="text-zinc-400">{breakdown(total, measuredFreshInput(total), freshInputIncomplete(total, usage.storageError))}</p>
            {!!total.missingCacheCalls && <p>{text('Wywołania bez danych o cache', 'Calls missing cache counts')} {format(total.missingCacheCalls)}</p>}
            {!!total.missingReasoningCalls && <p>{text('Wywołania bez danych o rozumowaniu', 'Calls missing reasoning counts')} {format(total.missingReasoningCalls)}</p>}
            {total.estimatedCredits !== undefined && <p>{creditLabel}{' '}
              {(incomplete || !!total.missingCreditCalls) && '≥ '}{credits.format(total.estimatedCredits)}</p>}
          </div>;
        })}
        {usage.recent.length>0 && <div>
          <h3 className="font-semibold">{text('Ostatnie wywołania w projekcie','Recent project calls')}</h3>
          <ol className="mt-1 space-y-2">
            {usage.recent.map(call=>{
              const estimate = estimateTokenCredits(call);
              return <li key={call.callId}>
                <p>{time.format(new Date(call.startedAt))} · {callLabel(call.reason)} · {call.provider} {call.model}</p>
                {call.counts ? callDetails(call.counts) : <p className="text-zinc-400">
                  {call.status==='PENDING' ? text('W toku','In progress') : text('Bez pomiaru','Unmeasured')}</p>}
                <p className="text-zinc-400">{creditLabel} {estimate === undefined ? '—' : credits.format(estimate)}</p>
              </li>;
            })}
          </ol>
        </div>}
      </div>}
    </section>;
  }
  return <>
    <button type="button" id="session-token-meter" popoverTarget={panel}
      aria-label={[label+' '+caption(number), opened, status, unmeasured].filter(Boolean).join(', ')}
      className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs tabular-nums hover:border-zinc-400">
      <span className="hidden text-zinc-400 sm:inline">{label}</span><span className="text-zinc-400 sm:hidden">{text('Tokeny', 'Tokens')}</span>{' '}
      <strong className="hidden lg:inline">{caption(number)}</strong><strong className="lg:hidden">{caption(compact)}</strong>
      {opened && !!atOpen?.session.calls && <span className="block text-emerald-300">{opened}</span>}
      {(status || unmeasured) && <span className={lastReading ? 'ml-1.5 text-amber-300' :
        'ml-1.5 hidden text-amber-300 sm:inline'}>{status || unmeasured}</span>}
    </button>
    {renderDetails()}
  </>;
});
