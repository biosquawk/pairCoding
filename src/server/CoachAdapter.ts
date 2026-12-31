import { coachIntent, observeProvider, observedProvider, type CoachInvocation, type CoachTelemetry } from './coach/CoachTelemetry';
import { coachTokenReason } from './coach/ModelBudget';
import type { CoachOutcome } from '../shared/coach-observability';
import { httpCoachFailure } from './coach/OpenAiUrlCoachProvider';
import { coachApiSecrets } from './coach/credentials';
import { Fault } from './coach/transport';
import { CodexFailure } from './coach/CodexProvider';
import { localizeDiagnostic } from '../shared/localizeDiagnostic';
import { randomUUID } from 'node:crypto';
import type { ChatEntry, CoachDecision, Document, Run, Session, TextEdit } from '../shared/protocol';
import type { ExternalSync, WorkspaceService } from './WorkspaceService';
import type { SessionController } from './SessionController';
import type { WriteGate } from './WriteGate';
import { viewOffsets } from './EditorView';
import { AppError } from './errors';
import { patchBetween } from './EditHistory';
import { buildContext, CoachContextTooLarge, CONTEXT_DOCUMENT_BYTES, contextFingerprint, isContextPathAllowed, isCoachWriteAllowed, matchesContextPattern, recentCoachMessages, redactSecrets } from './coach/context';
import type { CoachContext, EditorRequest } from './coach/context';
import { canRequestCoachFromEdit, commentInsertion, committedEditorRequest, editorRequestMatches, repeatsCommentRequest, requestedCommentText, sameEditorRequest } from './coach/editorRequest';
import { applyTextEdit } from './coach/edits';
import { chatTarget, CoachResponseRejected, hasDirectMuteRequest } from './coach/authorization';
import { parseCoachDecision } from './coach/schema';
import { defaultCoachProvider } from './coach/provider';
import type { CoachProvider } from './coach/provider';
import { requestedHistoryAction, requestsPreviousVersionComparison } from './coach/historyIntent';
export type { CoachProvider } from './coach/provider';
export const PASSIVE_EDIT_INTERVAL_MS=8000;
export function passiveEditWaitMs(now:number,lastStart:number):number {
  return Math.ceil(Math.max(0,PASSIVE_EDIT_INTERVAL_MS-(now-lastStart)));
}

export interface CoachOptions {
  workspace: WorkspaceService;
  session: SessionController;
  gate: WriteGate;
  emit: (type: string, payload: unknown) => void;
  onProposal: (decision: Extract<CoachDecision, { kind: 'PROPOSE' }>) => void;
  provider?: CoachProvider;
  telemetry?: { service: CoachTelemetry; projectId: string; exerciseId: string };
  /** Synchronous admission policy; omitted only by standalone adapters without a server transition. */
  canAnalyze?: () => boolean;
  /** Admit the full synchronous context read after the bound workspace/source capture releases. */
  readContext?: <T>(read: () => T, signal: AbortSignal) => Promise<T>;
  sensitiveValues?: readonly string[];
  restoredMessages?: readonly ChatEntry[];
  restoredRun?: NonNullable<CoachContext['lastRun']>;
  editorRequestDebounceMs?: number;
  locale?: () => NonNullable<CoachContext['locale']>;
  contextExtras?: () => Pick<CoachContext, 'locale'|'durableProject'|'sprint'>;
}
type Ready = { requestId: string; workspaceVersion: number; ready: boolean };
type Rendered = { stepId: string; interventionId: string; documentVersion: number };
type Pending = { reason: string; message?: ChatEntry; editorRequest?: EditorRequest };
type ChatAnalysis = { lostFocus: boolean };
type TelemetryEffects = { pending: Pending; calls: { call: CoachInvocation; started: number; answered: boolean }[];
  outcome?: CoachOutcome; code?: string };

type EditControl = { id: string; epoch: number; lease: string; deadline: number; editorPath?: string; taskEditPath?: string };
const historyMessages = {
  en: {
    missing: 'There is no matching edit in the active file’s history.',
    rejected: 'The history command was not applied. Check the active file and try again.',
    viewChanged: 'The file view changed during the history lookup. Open the file and ask again.',
    noPrevious: 'No previous version is available for comparison in the active file.',
    UNDO: { purpose: 'Undo edit', completed: 'Undid the last edit in ' },
    REDO: { purpose: 'Redo edit', completed: 'Redid the edit in ' },
  },
  pl: {
    missing: 'W historii aktywnego pliku nie ma zmiany do wykonania.',
    rejected: 'Nie wykonano polecenia historii. Sprawdź aktywny plik i spróbuj ponownie.',
    viewChanged: 'Widok pliku zmienił się podczas odczytu historii. Otwórz plik i zapytaj ponownie.',
    noPrevious: 'Brak poprzedniej wersji aktywnego pliku do porównania.',
    UNDO: { purpose: 'Cofnięcie zmiany', completed: 'Cofnięto ostatnią zmianę w ' },
    REDO: { purpose: 'Ponowienie zmiany', completed: 'Ponowiono zmianę w ' },
  },
};

/** Bounded coordinator. Provider outputs are data; only WriteGate can commit mutations. */
export class CoachAdapter {
  private readonly provider: CoachProvider;
  private readonly explicitOnly: boolean;
  private messages: ChatEntry[];
  private readonly interventions: CoachContext['previousInterventions'] = [];
  private readonly sensitive: readonly string[];
  private telemetryEffects?: TelemetryEffects;
  private readonly fingerprints = new Set<string>();
  private lastRun: CoachContext['lastRun'];
  private active = false;
  private pending: Pending | null = null;
  private activeRequest: Pending | null = null;
  private chatAnalysis: ChatAnalysis | null = null;
  private editorRequest: EditorRequest | undefined;
  private editTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPassiveStart: number | null = null;
  private controller: AbortController | null = null;
  private analysisTimer: ReturnType<typeof setTimeout> | null = null;
  private readyWaiter: { requestId: string; editMode?: 'editor' | 'chat'; accept: (payload: Ready) => void } | null = null;
  private renderedWaiter: { stepId: string; accept: (payload: Rendered) => void } | null = null;
  private closed = false;
  private generation = 0;
  private owned: { id: string; epoch: number; explicitEditor?: boolean } | null = null;
  private pointer: { id: string; path: string; version: number } | null = null;
  private fallbackAnnounced = false;
  private locallyAvailable = false;
  private lastFailure?: { reason: NonNullable<Session['aiStatusReason']>; diagnostic: NonNullable<Session['coachFailure']> };

  constructor(private readonly options: CoachOptions) {
    this.messages = structuredClone(options.restoredMessages?.slice(-20) ?? []);
    this.lastRun = options.restoredRun ? { ...structuredClone(options.restoredRun), previousSession: true } : null;
    this.provider = options.provider ?? defaultCoachProvider();
    if (this.provider.defaultModelTier && !options.session.state.coachModelTier)
      options.session.setCoachModelTier(this.provider.defaultModelTier);
    this.explicitOnly = this.provider.explicitOnly ?? (!!this.provider.mode && this.provider.mode !== 'INJECTED');
    this.sensitive = [...(options.sensitiveValues ?? []), ...coachApiSecrets()];
    options.session.on('veto', this.onVeto);
    options.session.on('invalidate', this.onInvalidate);
    options.session.on('state', this.onState);
    options.workspace.on('changed', this.onChanged);
    options.workspace.on('external', this.onExternal);
    this.refreshAvailability();
  }

  private setStatus(status: Session['aiStatus'], reason?: Session['aiStatusReason'], diagnostic?: Session['coachFailure']): void {
    const state = this.options.session.state;
    if (state.aiStatus !== status || state.aiStatusReason !== reason ||
        state.coachFailure?.code !== diagnostic?.code || state.coachFailure?.exitCode !== diagnostic?.exitCode)
      this.options.session.setAiStatus(status, reason, diagnostic);
  }

  private refreshAvailability(): void {
    if (this.options.workspace.settings.aiConsent && this.provider.mode !== 'LOCAL_FALLBACK')
      this.locallyAvailable = this.provider.locallyAvailable?.() ?? true;
    this.setIdleStatus();
  }

  private setIdleStatus(): void {
    if (!this.options.workspace.settings.aiConsent || this.provider.mode === 'LOCAL_FALLBACK') this.setStatus('OFF');
    else if (!this.locallyAvailable) this.setStatus('FAILED', 'PROVIDER_UNAVAILABLE', { code: 'PROVIDER_UNAVAILABLE' });
    else if (this.lastFailure) this.setStatus('FAILED', this.lastFailure.reason, this.lastFailure.diagnostic);
    else this.setStatus('READY'); // Admits a turn; authentication/service success is known only from a real response.
  }

  private failStatus(reason: NonNullable<Session['aiStatusReason']>, diagnostic: NonNullable<Session['coachFailure']>): void {
    this.lastFailure = { reason, diagnostic };
    this.setStatus('FAILED', reason, diagnostic);
  }

  private allowed(retryProvider = false, explicitEditor = false): boolean {
    const { session, workspace } = this.options;
    return !this.closed && this.options.canAnalyze?.() !== false && workspace.settings.aiConsent && this.locallyAvailable &&
      session.canCoach(retryProvider, explicitEditor);
  }

  private canDiscuss(retryProvider = false, finishHidden = false): boolean {
    return !this.closed && this.options.canAnalyze?.() !== false && this.locallyAvailable &&
      this.options.session.canDiscuss(retryProvider, finishHidden);
  }

  private isExplicit(pending: Pending | null): boolean {
    return !!pending && (!!pending.editorRequest || pending.reason === 'CHAT' && pending.message?.author === 'STUDENT');
  }

  private hasExplicitWork(): boolean {
    return !!this.editorRequest || this.isExplicit(this.activeRequest) || this.isExplicit(this.pending);
  }

  private nextRequest(): Pending | null {
    if (this.pending?.reason === 'CHAT') return this.pending;
    // A background trigger cannot displace a committed question during debounce.
    if (this.editorRequest) return this.editTimer ? null : { reason: 'EDITOR_REQUEST', editorRequest: this.editorRequest };
    return this.pending;
  }

  private canPump(): boolean {
    const next = this.nextRequest();
    const state = this.options.session.getSession();
    return next !== null && (this.isExplicit(next) ? this.canDiscuss(true) :
      state.lifecycle === 'RUNNING' && !state.timer.manualPaused && this.allowed());
  }

  /** Only the original CODE_CHANGED receipt calls this, in the write's FIFO
   * after ACK. Keep redacted text, not snapshots, viewport coordinates or authority. */
  savedEdit(document: Readonly<Document>, previousContent: string, editKind?: string): void {
    if (!canRequestCoachFromEdit(editKind)) return;
    const { workspace, session } = this.options;
    if (this.closed || this.options.canAnalyze?.() === false || !workspace.settings.aiConsent ||
        !session.canDiscuss(true, false, true)) return;
    const request = this.updateEditorRequestFromSave(document, previousContent, editKind === 'PASTE');
    if (request === 'CONTEXT_LIMIT') return;
    if (session.state.cooldownAfterVeto || !this.editorRequest && (session.state.aiStatus === 'FAILED' || this.activeRequest?.editorRequest)) return;
    if (!this.explicitOnly) this.preparePassiveEdit();
    if (request !== 'KEEP_DEADLINE') this.trigger('EDIT');
  }

  private preparePassiveEdit(): void {
    const { session } = this.options;
    if (!this.hasExplicitWork() && session.state.lifecycle === 'READY' && session.state.aiStatus === 'READY') {
      session.start(session.state.timer.limitMs, session.state.timer.pauseOnHidden);
    }
    // Queue the active explicit question immediately, not only after EDIT's
    // debounce. Its provider result may go stale and settle before that timer.
    if (this.activeRequest?.reason === 'CHAT' && this.pending?.reason !== 'CHAT')
      this.pending = this.activeRequest;
  }

  private updateEditorRequestFromSave(document: Readonly<Document>, previousContent: string, pasted: boolean):
    'SCHEDULE' | 'KEEP_DEADLINE' | 'CONTEXT_LIMIT' {
    const { workspace, session } = this.options;
    const { path, version, content } = document;
    const pending = this.editorRequest;
    const ordinarySave = pending && pending.path !== path ? 'KEEP_DEADLINE' : 'SCHEDULE';
    if (!/\.(java|py|js|jsx|ts|tsx)$/i.test(path)) return ordinarySave;
    if (!isContextPathAllowed(path) || !workspace.settings.contextPatterns.some(pattern => matchesContextPattern(path, pattern))) {
      if (committedEditorRequest(previousContent,content,undefined,/\.py$/i.test(path),pasted))
        this.error('COACH_FILE_EXCLUDED', this.options.locale?.() === 'en'
          ? 'This file is outside the AI context. Ask in chat or check the allowed file patterns.'
          : 'Plik jest poza kontekstem AI. Zadaj pytanie na czacie lub sprawdź wzorce plików w ustawieniach.');
      return ordinarySave;
    }

    const safe = redactSecrets(content, this.sensitive);
    const active = this.activeRequest?.editorRequest;
    const python = /\.py$/i.test(path);
    const previous = pending?.path === path ? pending : undefined;
    const request = committedEditorRequest(redactSecrets(previousContent, this.sensitive), safe, previous?.text, python, pasted);
    if (active?.path === path) {
      const superseded = active.intent !== 'EDIT' && request && !sameEditorRequest(active, request);
      const lostAnchor = (request || active.intent !== 'EDIT') &&
        !editorRequestMatches(safe, active.text, python).some(match => sameEditorRequest(active, match));
      // The newest cue can replace a hint while both comment lines still exist.
      // Cancel its effects synchronously while preserving queued editor work.
      if (superseded || lostAnchor) this.cancelAnalysis({ keepEditorDebounce: true });
    }
    if (!request) {
      if (previous !== undefined) this.clearDeferredEditorRequest();
      return ordinarySave;
    }

    const editorRequest = { ...request, path, documentVersion: version };
    if (Buffer.byteLength(safe, 'utf8') > CONTEXT_DOCUMENT_BYTES) {
      if (previous !== undefined) this.clearDeferredEditorRequest();
      this.reportEditorContextLimit(document, editorRequest);
      return 'CONTEXT_LIMIT';
    }
    // Keep the deadline on ordinary saves. Changed cue text or intent restarts it.
    const keepDeadline = this.editTimer && request.text === previous?.text && request.intent === previous.intent;
    this.editorRequest = editorRequest;
    session.noteNewFact('EDITOR');
    return keepDeadline ? 'KEEP_DEADLINE' : 'SCHEDULE';
  }

  private reportEditorContextLimit(document: Readonly<Document>, editorRequest: EditorRequest): void {
    const text = this.options.locale?.() === 'en'
      ? 'This file exceeds the coach context limit. Paste the relevant excerpt into chat to ask about it.'
      : 'Ten plik przekracza limit kontekstu trenera. Wklej potrzebny fragment do czatu, aby o niego zapytać.';
    // The write still owns the workspace FIFO. Its receipt already gives us the current anchor.
    if (this.options.session.state.activeFilePath === document.path)
      this.inlineHint(text, document, editorRequest.line, { fullReplyInChat: false });
    this.replyToChat(text, { reason: 'EDITOR_REQUEST', editorRequest });
  }

  private providerReadyForTrigger(explicit: boolean, question?: ChatEntry): boolean {
    const { session, locale } = this.options;
    if (this.provider.mode === 'LOCAL_FALLBACK') {
      this.setStatus('OFF');
      if (question || !this.fallbackAnnounced) {
        this.fallbackAnnounced = true;
        this.options.emit('CHAT_REPLY', { replyTo: question?.messageId ?? null,
          text: locale?.() === 'en'
            ? 'The AI coach is off. Check the provider configuration in PairCoach. You can continue editing.'
            : 'Trener AI jest wyłączony. Sprawdź konfigurację dostawcy w PairCoach. Możesz dalej edytować pliki.' });
      }
      return false;
    }

    if (session.state.aiStatus === 'OFF' || session.state.aiStatus === 'FAILED' && explicit) this.refreshAvailability();
    if (!this.locallyAvailable && question) {
      const text = locale?.() === 'en'
        ? 'The configured AI provider is unavailable on this machine. Check the PairCoach provider configuration.'
        : 'Skonfigurowany dostawca AI jest niedostępny. Sprawdź konfigurację dostawcy w PairCoach.';
      this.replyToChat(text, { reason: 'CHAT', message: question });
    }
    return this.locallyAvailable && (session.state.aiStatus !== 'FAILED' || explicit);
  }

  trigger(reason: 'EDIT' | 'CHAT' | 'RUN' | 'START' | 'OVERTIME', message?: ChatEntry): void {
    // Admission precedes even fallback replies, status changes and deferred triggers.
    if (this.closed || this.options.canAnalyze?.() === false) return;
    if (message?.author === 'STUDENT' && !this.messages.some(item => item.messageId === message.messageId)) {
      this.messages = recentCoachMessages([...this.messages, structuredClone(message)], 20);
    }
    const explicitChat = reason === 'CHAT' && message?.author === 'STUDENT';
    const explicitEditor = reason === 'EDIT' && !!this.editorRequest;
    const explicit = explicitChat || explicitEditor;
    if (this.explicitOnly && !explicit) return;
    if (explicitChat) {
      // A newer explicit request revokes the old decision even when no file version changed.
      // Advance freshness generation and abort its waits, but keep active single-flight until
      // the actual provider settles; enqueue below retains only this latest message ID.
      this.cancelAnalysis();
      this.options.session.noteNewFact('CHAT');
    }
    if ((reason === 'EDIT' || !this.editorRequest) && this.editTimer) { clearTimeout(this.editTimer); this.editTimer = null; }
    if (!this.options.workspace.settings.aiConsent) { this.abort(); this.setStatus('OFF'); return; }
    if (!this.providerReadyForTrigger(explicit, explicitChat ? message : undefined)) return;
    if (reason !== 'EDIT') return this.enqueueRequest({ reason, message });
    const delay = this.editorDelay();
    this.editTimer = setTimeout(() => {
      this.editTimer = null;
      // The question itself is already queued. Never leave a second, generic
      // EDIT behind it when the question is removed or another turn is busy.
      if (this.explicitOnly) {
        if (this.editorRequest) void this.pump();
      } else this.enqueueRequest({ reason, message });
    }, delay);
  }

  private editorDelay(): number {
    const request = this.editorRequest;
    if (!request) return 350;
    const delay = this.options.editorRequestDebounceMs ?? 350;
    // A brief pause after "AI: how" is usually mid-sentence. A finished
    // question keeps the normal delay. Unpunctuated prompts still get a turn.
    if (/^ai\s*:/iu.test(request.text) && !/[.!?…»”"']$/u.test(request.text))
      return Math.max(3500, delay);
    return delay;
  }

  private enqueueRequest(request: Pending): void {
    const activeChat = this.activeRequest?.reason === 'CHAT' ? this.activeRequest : null;
    if (request.reason === 'CHAT' || (this.pending?.reason !== 'CHAT' && !activeChat))
      this.pending = activeChat ?? request;
    void this.pump();
  }

  /** K calls with a real, completed Run, not arbitrary model claims. */
  updateRun(run: Run): void {
    if (this.closed || !run.finishedAt || this.lastRun?.runId === run.runId) return;
    this.lastRun = structuredClone(run);
    // Keep terminal facts for later context without unlocking veto or scheduling analysis during finish.
    if (this.options.canAnalyze?.() === false) return;
    this.options.session.noteNewFact('RUN');
    this.trigger('RUN');
  }

  private takeRequest(): Pending | undefined {
    if (this.active || !this.canPump()) return;
    const pending = this.nextRequest()!;
    if (pending.reason === 'EDIT' && !pending.editorRequest && this.lastPassiveStart !== null) {
      const remaining = passiveEditWaitMs(performance.now(),this.lastPassiveStart);
      if (remaining) {
        if (!this.editTimer) this.editTimer = setTimeout(() => { this.editTimer = null; void this.pump(); }, remaining);
        return;
      }
    }
    if (pending === this.pending || pending.editorRequest && this.pending?.reason === 'EDIT') this.pending = null;
    if (pending.editorRequest) this.editorRequest = undefined;
    return pending;
  }

  private attachRequest(context: CoachContext, pending: Pending): boolean {
    context.trigger = { reason: pending.reason, messageId: pending.message?.messageId ?? null };
    if (pending.reason === 'CHAT') {
      const target = pending.message?.author === 'STUDENT' && chatTarget(pending.message.text);
      if (target === 'TASK') return this.attachTaskRequest(context, pending);
      if (target === 'CHAT_ONLY') {
        context.chatOnly = true;
        context.allowedProposalKinds = [];
      }
      const document = context.documents.find(doc => doc.path === context.activeFilePath);
      if (document) {
        const history = this.options.gate.historyStatus(document.path);
        if (history.documentVersion === document.version && (history.undo > 0 || history.redo > 0)) context.fileHistory = history;
      }
    }
    if (!pending.editorRequest) return true;
    const request = pending.editorRequest;
    const document = context.documents.find(doc => doc.path === request.path);
    const match = document && this.locateEditorRequest(request, document.content, document.version);
    if (!document || !match) {
      this.error('COACH_EDITOR_ANCHOR_LOST', context.locale === 'en'
        ? 'Cannot locate the question in the current file. Ask in chat.'
        : 'Nie udało się odnaleźć pytania w aktualnej wersji pliku. Zadaj je na czacie.');
      return false;
    }
    context.editorRequest = { ...request, line: match.line, documentVersion: document.version };
    context.allowedProposalKinds = [];
    return true;
  }

  private attachTaskRequest(context: CoachContext, pending: Pending): boolean {
    const path = context.taskFilePath;
    const document = context.documents.find(item => item.path === path);
    if (!path || !document || document.readOnly || !isCoachWriteAllowed(path, this.options.workspace.settings, path)) {
      this.replyToChat(context.locale === 'en'
        ? 'I need an editable Markdown task file included in the exercise context in implementation mode. No file was changed.'
        : 'Potrzebuję zapisywalnego pliku Markdown z treścią zadania w kontekście ćwiczenia w trybie implementacji. Pliki pozostały bez zmian.', pending);
      return false;
    }
    // Project the requested document for this turn only. Leave the actual tab alone until the first saved step.
    context.activeFilePath = context.taskEditPath = path;
    context.view = null;
    context.allowedProposalKinds = [];
    return true;
  }

  private locateEditorRequest(request: EditorRequest, content: string, documentVersion: number) {
    const matches = editorRequestMatches(content, request.text, /\.py$/i.test(request.path));
    if (documentVersion === request.documentVersion) return matches.find(match => match.line === request.line);
    if (matches.length === 1) return matches[0];
  }

  private historyPreview(context: CoachContext, history: NonNullable<CoachContext['fileHistory']>,
      decision: Extract<CoachDecision, { kind: 'HISTORY_READ' }>) {
    const { session, workspace, gate } = this.options;
    const changed = () => this.changedHistoryReply(context.locale);
    if (session.state.presence === 'HIDDEN' || session.state.activeFilePath !== history.path ||
        workspace.workspaceVersion !== context.workspaceVersion) return changed();
    const { action, steps } = decision;
    if (steps > (action === 'UNDO' ? history.undo : history.redo)) {
      return { kind: 'REPLY' as const, text: context.locale === 'en'
        ? 'That version is unavailable in the active file’s edit history.'
        : 'Tej wersji nie ma w historii edycji aktywnego pliku.' };
    }
    let source: string;
    try { source = gate.readHistory(history.path, history.documentVersion, action, steps); }
    catch (error) {
      // The pinned read can discover a filesystem edit before the watcher does.
      if (error instanceof AppError && ['VERSION_CONFLICT', 'FILE_NOT_FOUND', 'DISK_CONFLICT'].includes(error.code))
        return changed();
      throw error;
    }
    const previous = redactSecrets(source, this.sensitive);
    const truncated = Buffer.byteLength(previous, 'utf8') > CONTEXT_DOCUMENT_BYTES;
    const excerpt = truncated ? previous.slice(0, CONTEXT_DOCUMENT_BYTES / 4) : previous;
    // A bounded preview must not end on half of a Unicode character.
    const content = excerpt.replace(/[\uD800-\uDBFF]$/u, '');
    context.fileHistory = { ...history, preview: { action, steps, content, truncated } };
  }

  private changedHistoryReply(locale: CoachContext['locale']): CoachDecision {
    return { kind: 'REPLY', text: historyMessages[locale ?? 'pl'].viewChanged };
  }

  private async answerHistory(context: CoachContext, pending: Pending, decision: Extract<CoachDecision, { kind: 'HISTORY_READ' }>,
    signal: AbortSignal, renewDeadline: () => void, current: () => boolean): Promise<CoachDecision | undefined> {
    const history = context.fileHistory;
    if (!history || pending.reason !== 'CHAT' || !pending.message) return decision;
    const unavailable = this.historyPreview(context, history, decision);
    if (!current()) return;
    if (unavailable) return unavailable;
    // The model's history selection passed validation and produced a preview.
    // The follow-up response has its own receipt and may fail independently.
    this.telemetryEffects?.calls.at(-1)?.call.finish('DELIVERED');
    renewDeadline();
    const raw = await this.invokeProvider(context, pending, signal);
    this.observedAnswer();
    if (!current()) return;
    if (this.options.session.state.activeFilePath !== history.path ||
        this.readDocumentIfAvailable(history.path)?.version !== history.documentVersion)
      return this.changedHistoryReply(context.locale);
    const reply = parseCoachDecision(raw);
    this.telemetryEffects?.calls.at(-1)?.call.decision(reply.kind);
    if (reply.kind !== 'REPLY') throw new CoachResponseRejected('EDITOR_SCOPE');
    return reply;
  }

  private directHistoryComparison(context: CoachContext, pending: Pending): CoachDecision | undefined {
    if (!this.explicitOnly || pending.reason !== 'CHAT' || pending.message?.author !== 'STUDENT' ||
        !requestsPreviousVersionComparison(pending.message.text)) return;
    return context.fileHistory?.undo ? { kind: 'HISTORY_READ', action: 'UNDO', steps: 1 }
      : { kind: 'REPLY', text: historyMessages[context.locale ?? 'pl'].noPrevious };
  }

  private turnFingerprint(context: CoachContext, pending: Pending): string | undefined {
    if (pending.editorRequest) return;
    return pending.reason === 'CHAT' && pending.message ? 'CHAT:' + pending.message.messageId : contextFingerprint(context);
  }

  private rememberCompletedTurn(context: CoachContext, pending: Pending, fingerprint: string | undefined, signal: AbortSignal): void {
    // Plain edits deduplicate on domain facts. Editor questions use commit deltas.
    if (fingerprint === undefined || signal.aborted) return;
    if (pending.reason === 'CHAT' && !this.explicitOnly) this.fingerprints.add(contextFingerprint(context));
    this.fingerprints.add(fingerprint);
    while (this.fingerprints.size > 200) this.fingerprints.delete(this.fingerprints.values().next().value!);
  }

  private reportAnalysisFailure(error: unknown, pending: Pending, capturing: boolean, locale: NonNullable<CoachContext['locale']>): void {
    // Provider error bodies can include private request content or keys.
    const requestId = pending.message?.messageId;
    if (error instanceof CoachContextTooLarge) {
      const text = locale === 'en'
        ? 'The coach request is too large. Shorten it or narrow the file context.'
        : 'Żądanie do trenera jest za duże. Skróć je lub zawęź kontekst plików.';
      if (pending.message) this.replyToChat(text, pending);
      else this.error(error.message, text);
      return;
    }
    if (error instanceof Fault) {
      const status = httpCoachFailure(error);
      this.failStatus(status.reason, { code: status.diagnostic });
      const messages = locale === 'en'
        ? ['The coach reached its HTTP time limit.', 'The coach HTTP response was rejected.', 'The coach HTTP provider is temporarily unavailable.']
        : ['Przekroczono limit czasu dostawcy HTTP.', 'Odpowiedź trenera HTTP została odrzucona.', 'Dostawca HTTP trenera jest obecnie niedostępny.'];
      const message = status.outcome === 'TIMEOUT' ? messages[0] :
        status.outcome === 'VALIDATION_REJECTED' ? messages[1] : messages[2];
      this.error(status.code, message, requestId);
      return;
    }
    if (error instanceof CodexFailure) {
      this.failStatus('PROVIDER_FAILURE', error.diagnostic);
      const code = error.diagnostic.code;
      const message = localizeDiagnostic(code, locale);
      this.error(code, message.startsWith(code + ': ') ? message.slice(code.length + 2) : message, requestId);
      return;
    }
    const code = capturing ? 'COACH_CONTEXT_UNAVAILABLE' : 'COACH_RESPONSE_REJECTED';
    const text = capturing ? 'Kontekst trenera jest obecnie niedostępny; zachowano pracę w edytorze.' :
      error instanceof CoachResponseRejected ? error.safeMessage :
      'Odpowiedź trenera jest nieprawidłowa lub nieaktualna; zachowano pracę.';
    this.failStatus(capturing ? 'CONTEXT_UNAVAILABLE' : 'PROVIDER_FAILURE', { code });
    this.error(code, text, requestId);
  }

  private invokeProvider(context: CoachContext, pending: Pending, signal: AbortSignal): Promise<unknown> {
    // Keep at most one actual provider invocation alive even if it ignores abort.
    const snapshot = structuredClone(context);
    const scope = this.options.telemetry;
    const call = scope?.service.begin({sessionId:this.options.session.state.sessionId,projectId:scope.projectId,
      exerciseId:scope.exerciseId, file:context.editorRequest?.path, provider:observedProvider(this.provider.mode),
      modelTier:context.modelTier, reason:coachTokenReason(context), intent:coachIntent(context)});
    const receipt = call ? {call,started:performance.now(),answered:false} : undefined;
    if (receipt) this.telemetryEffects?.calls.push(receipt);
    const invoke = () => this.provider.decide(snapshot, signal);
    try { return observeProvider(call,invoke); }
    finally { if (pending.reason === 'EDIT' && !pending.editorRequest) this.lastPassiveStart = performance.now(); }
  }

  private observedAnswer() {
    const receipt = this.telemetryEffects?.calls.at(-1);
    if (!receipt) return;
    receipt.answered = true;
    receipt.call.provider({fallbackProviderMs:performance.now()-receipt.started});
  }

  private observedEffect(outcome: CoachOutcome, pending?: Pending) {
    const effects = this.telemetryEffects;
    if (!effects || pending && effects.pending !== pending || effects.outcome === 'APPLIED') return;
    if (outcome === 'DELIVERED' && effects.outcome === 'STALE_FALLBACK') return;
    effects.outcome = outcome;
  }

  private observedFailure(effects: TelemetryEffects | undefined, error: unknown) {
    if (!effects || effects.outcome === 'APPLIED' || effects.outcome === 'TIMEOUT') return;
    if (error instanceof Fault) {
      const failure = httpCoachFailure(error);
      effects.outcome = failure.outcome;
      effects.code = failure.code;
      return;
    }
    const code = error instanceof CodexFailure ? error.diagnostic.code : undefined;
    const rejected = effects.calls.at(-1)?.answered || error instanceof CoachResponseRejected ||
      code === 'COACH_CODEX_INVALID_RESPONSE' || code === 'COACH_CODEX_TOOL_EVENT';
    effects.outcome = code === 'COACH_CODEX_TIMEOUT' ? 'TIMEOUT' : rejected ? 'VALIDATION_REJECTED' : 'PROVIDER_ERROR';
    effects.code = code ?? (rejected ? 'COACH_RESPONSE_REJECTED' : 'COACH_PROVIDER_ERROR');
  }

  private localDecision(context: CoachContext, pending: Pending): CoachDecision | undefined {
    if (context.editorRequest?.intent === 'COMMENT') {
      const text = requestedCommentText(context.editorRequest.text);
      if (text !== undefined) return { kind: 'REPLY', text };
    }
    if (pending.reason !== 'CHAT' || pending.message?.author !== 'STUDENT') return;
    const command = pending.message.text.trim().toLowerCase();
    if (command !== '/undo' && command !== '/redo') return;
    if (!context.fileHistory) return { kind: 'REPLY', text: context.locale === 'en'
      ? 'No active file has edit history.' : 'Brak aktywnego pliku z historią edycji.' };
    return { kind: 'HISTORY_APPLY', action: command === '/undo' ? 'UNDO' : 'REDO' };
  }

  private beginChatAnalysis(pending: Pending): ChatAnalysis | null {
    if (!this.explicitOnly || pending.reason !== 'CHAT' || pending.message?.author !== 'STUDENT') return null;
    return { lostFocus: false };
  }

  private canReportAnalysisFailure(generation: number, signal: AbortSignal): boolean {
    return this.isCurrentAnalysis(generation, signal) && !this.closed && this.options.canAnalyze?.() !== false;
  }

  private needsChatFallback(pending: Pending, decision: CoachDecision, currentForEffects: () => boolean): boolean {
    return pending.reason === 'CHAT' && decision.kind !== 'MUTE' && !currentForEffects();
  }

  private markProviderSuccess(local: CoachDecision | undefined, comparison: CoachDecision | undefined, context: CoachContext): void {
    if (local || (comparison && !context.fileHistory?.preview)) return;
    this.lastFailure = undefined;
    this.setStatus('READY');
  }

  private async pump(): Promise<void> {
    const pending = this.takeRequest();
    if (!pending) return;
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.active = true;
    this.activeRequest = pending;
    const effects: TelemetryEffects | undefined = this.options.telemetry ? {pending,calls:[]} : undefined;
    this.telemetryEffects = effects;
    this.setStatus('THINKING');
    let locale = this.options.locale?.() ?? 'pl';
    const expireAnalysis = () => {
      if (effects) { effects.outcome = 'TIMEOUT'; effects.code = 'COACH_ANALYSIS_TIMEOUT'; }
      controller.abort();
      this.failStatus('ANALYSIS_TIMEOUT', { code: 'PROVIDER_UNAVAILABLE' });
      this.error('COACH_ANALYSIS_TIMEOUT', locale === 'en'
        ? 'The coach reached its 30-second analysis limit. You can continue editing.'
        : 'Przekroczono limit 30 s analizy trenera. Edytor pozostaje dostępny.', pending.message?.messageId);
    };
    let analysisTimeout = setTimeout(expireAnalysis, 30000);
    this.analysisTimer = analysisTimeout;
    const renewDeadline = () => {
      clearTimeout(analysisTimeout);
      analysisTimeout = setTimeout(expireAnalysis, 30000);
      this.analysisTimer = analysisTimeout;
    };
    const chatAnalysis = this.beginChatAnalysis(pending);
    this.chatAnalysis = chatAnalysis;
    const currentForEffects = (context: CoachContext) =>
      !chatAnalysis?.lostFocus && this.fresh(context, generation, controller.signal);
    const explicit = this.isExplicit(pending);
    let capturing = true;
    try {
      // Singleflight/controller are claimed BEFORE the admission hook's first await.
      // Legacy callers still build synchronously here, inside this guarded lifecycle.
      const read = this.contextReader(generation, controller.signal, pending);
      const context = this.options.readContext ? await this.options.readContext(read, controller.signal) : read();
      locale = context.locale ?? locale;
      const currentAnswer = () => explicit ? this.canDeliverChat(context, generation, controller.signal) : currentForEffects(context);
      if (!currentAnswer()) return;
      if (!this.attachRequest(context, pending)) return;
      const fingerprint = this.turnFingerprint(context, pending);
      if (fingerprint !== undefined && this.fingerprints.has(fingerprint)) return;
      capturing = false;
      const local = this.localDecision(context, pending);
      const comparison = this.directHistoryComparison(context, pending);
      const raw = local ?? comparison ?? await this.invokeProvider(context, pending, controller.signal);
      if (local == null && comparison == null) this.observedAnswer();
      if (!currentAnswer()) return;
      let decision = parseCoachDecision(raw);
      effects?.calls.at(-1)?.call.decision(decision.kind);
      if (decision.kind === 'HISTORY_READ') {
        const historyCurrent = () => chatAnalysis ? currentAnswer() : currentForEffects(context);
        const reply = await this.answerHistory(context, pending, decision, controller.signal, renewDeadline, historyCurrent);
        if (!reply || !historyCurrent()) return;
        decision = reply;
      }
      clearTimeout(analysisTimeout);
      this.chatAnalysis = null;
      this.activeRequest = null; // A decision in the effect phase must not be replayed after focus loss.
      this.markProviderSuccess(local, comparison, context);
      if (explicit && decision.kind === 'SILENT') {
        const text = locale === 'en' ? 'The coach returned no answer to the editor request.'
          : 'Trener nie zwrócił odpowiedzi na prośbę z edytora.';
        if (pending.editorRequest) this.deliverEditorText(text, pending.editorRequest, pending);
        this.error('COACH_EMPTY_RESPONSE', pending.editorRequest ? text :
          locale === 'en' ? 'The coach returned no answer. Ask again.' : 'Trener nie zwrócił odpowiedzi. Spróbuj ponownie.', pending.message?.messageId);
      } else if (context.chatOnly || this.needsChatFallback(pending, decision, () => currentForEffects(context))) this.deliverChatOnly(decision, context, pending);
      else await this.applyDecision(decision, context, pending, generation, controller.signal);
      if (decision.kind === 'SILENT' && effects) {
        effects.outcome = 'SILENT';
        if (explicit) effects.code = 'COACH_EMPTY_RESPONSE';
      }
      this.rememberCompletedTurn(context, pending, fingerprint, controller.signal);
    } catch (error) {
      if (this.canReportAnalysisFailure(generation, controller.signal)) {
        this.observedFailure(effects,error);
        this.reportAnalysisFailure(error, pending, capturing, locale);
      }
    } finally {
      const outcome = effects?.outcome ?? 'ABORTED';
      for (const {call,started,answered} of effects?.calls ?? []) {
        if (!answered) call.provider({fallbackProviderMs:performance.now()-started});
        call.finish(outcome, effects?.code ?? (outcome === 'ABORTED' ? 'COACH_TURN_ABORTED' : undefined));
      }
      this.telemetryEffects = undefined;
      this.settleAnalysis(pending, controller, chatAnalysis, analysisTimeout);
    }
  }

  private settleAnalysis(pending: Pending, controller: AbortController, chatAnalysis: ChatAnalysis | null,
    analysisTimeout: ReturnType<typeof setTimeout>): void {
    clearTimeout(analysisTimeout);
    if (this.analysisTimer === analysisTimeout) this.analysisTimer = null;
    this.releaseOwned();
    this.publishControl(); // Releases CONTROL_PREPARE on timeout or rejection.
    if (this.controller === controller) this.controller = null;
    if (this.chatAnalysis === chatAnalysis) this.chatAnalysis = null;
    this.active = false;
    if (this.activeRequest === pending) this.activeRequest = null;
    if (!this.closed && this.options.session.getSession().aiStatus === 'THINKING') this.setIdleStatus();
    if (this.canPump()) queueMicrotask(() => void this.pump());
  }

  private contextReader(generation: number, signal: AbortSignal, pending: Pending): () => CoachContext {
    // Only freshness metadata is captured before admission, never files/messages/view/run.
    const epoch = this.options.session.getSession().controlEpoch;
    const version = this.options.workspace.workspaceVersion;
    return () => {
      signal.throwIfAborted();
      const explicit = this.isExplicit(pending);
      if (generation !== this.generation || !(explicit ? this.canDiscuss() : this.allowed()) ||
          epoch !== this.options.session.getSession().controlEpoch || !explicit && version !== this.options.workspace.workspaceVersion)
        throw new Error('COACH_CONTEXT_REVOKED');
      const locale = this.options.locale?.();
      const context={...buildContext(this.options.workspace, this.options.session.getSession(), this.messages,
        this.lastRun, this.interventions, this.sensitive, this.options.session.getEditorView(), pending.editorRequest),
        ...(locale && {locale}), ...this.options.contextExtras?.()};
      if(context.sprint)context.allowedEvidenceIds=[...new Set([...(context.allowedEvidenceIds??[]),...context.sprint.sources.map(s=>s.id)])];
      return context;
    };
  }

  private isCurrentAnalysis(generation: number, signal: AbortSignal): boolean {
    return !signal.aborted && generation === this.generation;
  }

  private fresh(context: CoachContext, generation: number, signal: AbortSignal, explicitEditor = false): boolean {
    return this.isCurrentAnalysis(generation, signal) && this.allowed(false, explicitEditor) &&
      context.controlEpoch === this.options.session.getSession().controlEpoch &&
      context.workspaceVersion === this.options.workspace.workspaceVersion;
  }

  private canDeliverChat(context: CoachContext, generation: number, signal: AbortSignal): boolean {
    return this.isCurrentAnalysis(generation, signal) && this.canDiscuss(false, !!this.chatAnalysis) &&
      context.controlEpoch === this.options.session.getSession().controlEpoch;
  }

  private deliverChatOnly(decision: CoachDecision, context: CoachContext, pending: Pending): void {
    if (decision.kind === 'REPLY') return this.replyToChat(decision.text, pending);
    if (decision.kind === 'HINT') {
      this.assertHintEvidence(decision, context);
      return this.replyToChat(decision.text, pending);
    }
    if (decision.kind === 'EDIT') return this.offerStaleEditorPlan(decision, pending, context);
    if (decision.kind === 'HISTORY_APPLY') {
      return this.replyToChat(context.locale === 'en'
        ? 'The code or window focus changed during the analysis. The file was not edited automatically.'
        : 'Kod lub fokus okna zmienił się podczas analizy. Nie zmodyfikowano pliku automatycznie.', pending);
    }
    this.replyToChat(context.locale === 'en'
      ? 'The code or window focus changed during the analysis. No automatic action was applied.'
      : 'Kod lub fokus okna zmienił się podczas analizy. Nie wykonano automatycznej zmiany.', pending);
  }

  private assertHintEvidence(decision: Extract<CoachDecision, { kind: 'HINT' }>, context: CoachContext): void {
    const evidence = new Set(context.allowedEvidenceIds ?? []);
    if (decision.evidenceIds.some(id => !evidence.has(id))) throw new CoachResponseRejected('EVIDENCE');
  }

  private visibleEditorDocument(path: string): Document | undefined {
    const { session } = this.options;
    if (session.state.activeFilePath !== path || session.state.presence === 'HIDDEN') return;
    return this.readDocumentIfAvailable(path);
  }

  private readDocumentIfAvailable(path: string): Document | undefined {
    try { return this.options.workspace.getDocument(path); }
    catch (error) {
      if (!(error instanceof AppError) || (error.code !== 'FILE_NOT_FOUND' && error.code !== 'WORKSPACE_BUSY')) throw error;
    }
  }

  private editorWriteState(context: CoachContext, generation: number, signal: AbortSignal) {
    const request = context.editorRequest!;
    const { workspace } = this.options;
    const current = this.visibleEditorDocument(request.path);
    const writable = !!current && !current.readOnly && isCoachWriteAllowed(request.path, workspace.settings);
    const stale = current?.version !== request.documentVersion || workspace.workspaceVersion !== context.workspaceVersion;
    const mayWrite = !stale && this.fresh(context, generation, signal, request.intent !== 'HINT');
    return { writable, stale, mayWrite };
  }

  private async applyEditorDecision(decision: CoachDecision, context: CoachContext, pending: Pending, generation: number, signal: AbortSignal): Promise<void> {
    const request = context.editorRequest!;
    try {
      const { writable, stale, mayWrite } = this.editorWriteState(context, generation, signal);
      if (decision.kind === 'EDIT') {
        await this.applyExplicitEditorPlan(decision, context, pending, generation, signal, mayWrite, stale);
        return;
      }
      const text = this.editorReplyText(decision, context, writable && mayWrite);
      if (request.intent === 'COMMENT' && decision.kind === 'REPLY') {
        await this.applyEditorCommentReply(text, context, pending, generation, signal, writable && mayWrite);
        return;
      }
      this.deliverEditorText(text, request, pending);
    } finally {
      if (this.editorRequest === pending.editorRequest && generation === this.generation) this.editorRequest = undefined;
    }
  }

  private editorReplyText(decision: CoachDecision, context: CoachContext, mayWrite: boolean): string {
    if (context.editorRequest?.intent === 'EDIT' && mayWrite) throw new CoachResponseRejected('EDITOR_SCOPE');
    if ((decision.kind !== 'REPLY' && decision.kind !== 'HINT') || !decision.text.trim())
      throw new CoachResponseRejected('EDITOR_SCOPE');
    if (decision.kind === 'HINT') this.assertHintEvidence(decision, context);
    return decision.text;
  }

  private async applyExplicitEditorPlan(decision: Extract<CoachDecision, { kind: 'EDIT' }>, context: CoachContext,
      pending: Pending, generation: number, signal: AbortSignal, mayWrite: boolean, stale: boolean): Promise<void> {
    const request = context.editorRequest!;
    if (request.intent !== 'EDIT' || decision.path !== request.path || decision.documentVersion !== request.documentVersion ||
        decision.workspaceVersion !== context.workspaceVersion) throw new CoachResponseRejected('EDITOR_SCOPE');
    if (!mayWrite) {
      if (stale) this.offerStaleEditorPlan(decision, pending, context);
      return;
    }
    const savedBeforeSwitch = await this.executePlan(decision, context, generation, signal, request, rejected => {
      if (this.canDeliverChat(context, generation, signal)) this.offerStaleEditorPlan(decision, pending, context, rejected);
    });
    if (savedBeforeSwitch !== undefined && this.isCurrentAnalysis(generation, signal) && this.canDiscuss()) {
      const total = decision.steps.length;
      this.replyToChat(context.locale === 'en'
        ? `You switched files during the edit. Saved ${savedBeforeSwitch} of ${total} edit steps.`
        : `Przełączono plik w trakcie edycji. Zapisano ${savedBeforeSwitch} z ${total} kroków edycji.`, pending);
    }
  }

  private async applyEditorCommentReply(text: string, context: CoachContext, pending: Pending, generation: number,
      signal: AbortSignal, mayWrite: boolean): Promise<void> {
    const request = context.editorRequest!;
    if (repeatsCommentRequest(request.text, text)) {
      this.replyToChat(context.locale === 'en'
        ? 'The coach repeated the request. The original comment was preserved.'
        : 'Trener powtórzył polecenie. Zachowano oryginalny komentarz.', pending);
      return;
    }
    if (!mayWrite) {
      this.deliverEditorText(text, request, pending);
      return;
    }

    const alreadyShared = Array.from(text).length > 400;
    if (alreadyShared) this.deliverEditorText(text, request, pending);
    const document = context.documents.find(doc => doc.path === request.path)!;
    const step = commentInsertion(document.content, request, /\.py$/i.test(request.path), text);
    const purpose = context.locale === 'en' ? 'Add a comment' : 'Dopisanie komentarza';
    const savedBeforeSwitch = await this.executePlan({ kind: 'EDIT', purpose, path: request.path, documentVersion: request.documentVersion,
      workspaceVersion: context.workspaceVersion, steps: [step] }, context, generation, signal, request, () => {
      if (!alreadyShared && this.canDeliverChat(context, generation, signal)) this.replyToChat(text, pending);
    });
    if (savedBeforeSwitch === 0 && !alreadyShared && this.isCurrentAnalysis(generation, signal) && this.canDiscuss())
      this.replyToChat(text, pending);
  }

  private async applyHintDecision(decision: Extract<CoachDecision, { kind: 'HINT' }>, context: CoachContext, pending: Pending, generation: number, signal: AbortSignal): Promise<void> {
    this.assertHintEvidence(decision, context);
    if (Array.from(decision.text).length > 400) return this.replyToChat(decision.text, pending);
    const invalidAnchor = this.invalidHintAnchor(decision, context);
    if (invalidAnchor) {
      // Keep a valid hint's text without pointing at invalid coordinates.
      this.clearPointer();
      if (pending.reason === 'EDIT') return this.inlineHint(decision.text, invalidAnchor.document, invalidAnchor.line);
      return this.replyToChat(decision.text, pending);
    }
    const id = randomUUID();
    this.clearPointer();
    // A warning tied to code always points at that code; its visibility must
    // not depend on the model's independent showPointer preference.
    if ((decision.showPointer || decision.severity === 'WARNING') && decision.range !== null && decision.path !== null && decision.documentVersion !== null) {
      this.pointer = { id, path: decision.path, version: decision.documentVersion };
      this.options.emit('COACH_POINTER', { id, path: decision.path, documentVersion: decision.documentVersion, range: decision.range, clear: false });
    }
    const { kind: _, showPointer: __, ...hint } = decision;
    // Quotes are selected by the application from the exact admitted fragment, never reconstructed by the model.
    const citations=context.sprint?.sources.filter(s=>decision.evidenceIds.includes(s.id)).map(s=>
      s.sourceTitle+' / '+s.section+(s.quote?' — „'+s.quote+'”':''))??[];

    const text = redactSecrets(hint.text, this.sensitive);
    this.options.emit('COACH_HINT_BUBBLE', { id, ...hint, text });
    this.observedEffect('DELIVERED', pending);
    this.rememberReply(text);
    if(citations.length)this.options.emit('CHAT_REPLY',{replyTo:null,text:redactSecrets(citations.slice(0,2).join('\n'),this.sensitive)});
    await this.remember(decision.kind, decision.path, generation, signal);
  }

  private invalidHintAnchor(decision: Extract<CoachDecision, { kind: 'HINT' }>, context: CoachContext):
    { document: CoachContext['documents'][number]; line: number } | undefined {
    if (!decision.path) return;
    const document = context.documents.find(doc => doc.path === decision.path);
    if (!document) throw new Error('STALE_HINT');
    const source = this.options.workspace.getDocument(decision.path);
    if (document.version !== decision.documentVersion || source.version !== decision.documentVersion) throw new Error('STALE_HINT');
    // A redacted view is not a coordinate system for the original document.
    if (document.content !== source.content) throw new Error('UNMAPPED_HINT');
    if (!decision.range) return;
    try { viewOffsets(document.content, null, decision.range); }
    catch (error) {
      if (!(error instanceof AppError) || error.code !== 'INVALID_VIEW') throw error;
      return { document, line: decision.range.startLine };
    }
  }

  private async applyDecision(decision: CoachDecision, context: CoachContext, pending: Pending, generation: number, signal: AbortSignal): Promise<void> {
    if (pending.editorRequest) return this.applyEditorDecision(decision, context, pending, generation, signal);
    switch (decision.kind) {
      case 'SILENT': return;
      case 'HISTORY_READ': throw new CoachResponseRejected('EDITOR_SCOPE');
      case 'HISTORY_APPLY': return this.executeHistory(decision.action, context, pending, generation, signal);
      case 'REPLY':
        if (pending.reason === 'EDIT') return this.inlineHint(decision.text, context.documents.find(doc => doc.path === context.activeFilePath),
          context.view?.cursor?.line ?? 1);
        return this.replyToChat(decision.text, pending);
      case 'HINT': return this.applyHintDecision(decision, context, pending, generation, signal);
      case 'PROPOSE': return this.applyProposalDecision(decision, context, generation, signal);
      case 'MUTE': return this.applyMuteDecision(decision, context, pending);
      case 'EDIT': return this.applyPlan(decision, context, pending, generation, signal);
    }
  }

  private async applyPlan(decision: Extract<CoachDecision, { kind: 'EDIT' }>, context: CoachContext, pending: Pending,
      generation: number, signal: AbortSignal): Promise<void> {
    const chat = pending.reason === 'CHAT';
    const saved = await this.executePlan(decision, context, generation, signal, undefined, chat ? rejected => {
      if (this.canDeliverChat(context, generation, signal)) this.offerStaleEditorPlan(decision, pending, context, rejected);
    } : undefined);
    if (!chat || saved !== decision.steps.length || !this.isCurrentAnalysis(generation, signal)) return;
    const label = context.taskEditPath
      ? (context.locale === 'en' ? 'Saved the exercise in ' : 'Zapisano zadanie w pliku ')
      : (context.locale === 'en' ? 'Saved changes in ' : 'Zapisano zmiany w pliku ');
    this.replyToChat(label + decision.path + '.', pending);
  }

  private async applyProposalDecision(decision: Extract<CoachDecision, { kind: 'PROPOSE' }>, context: CoachContext,
      generation: number, signal: AbortSignal): Promise<void> {
    if (decision.proposalKind === 'GENERATE_TESTS' || !context.allowedProposalKinds?.includes(decision.proposalKind))
      throw new CoachResponseRejected('CAPABILITY');
    if (decision.paths.some(path => !isContextPathAllowed(path))) throw new Error('PROPOSAL_PATH_DENIED');
    this.options.onProposal({ ...decision, questionText: redactSecrets(decision.questionText, this.sensitive) });
    this.observedEffect('DELIVERED');
    await this.remember(decision.kind, null, generation, signal);
  }

  private applyMuteDecision(decision: Extract<CoachDecision, { kind: 'MUTE' }>, context: CoachContext, pending: Pending): void {
    const message = pending.message;
    // Only the current explicit chat request can authorize muting.
    if (pending.reason !== 'CHAT' || message?.author !== 'STUDENT' || context.trigger?.reason !== 'CHAT' ||
        message.messageId !== decision.sourceUserMessageId || context.trigger.messageId !== message.messageId ||
        !hasDirectMuteRequest(message.text)) throw new CoachResponseRejected('MUTE');
    this.options.session.mute(decision.durationSeconds);
    this.observedEffect('APPLIED', pending);
  }

  private replyToChat(text: string, pending: Pending): void {
    const redacted = redactSecrets(text, this.sensitive);
    this.options.emit('CHAT_REPLY', { replyTo: pending.message?.messageId ?? null, text: redacted,
      ...(pending.editorRequest ? { source: 'EDITOR_REQUEST' } : {}) });
    this.observedEffect('DELIVERED', pending);
    this.rememberReply(redacted);
  }

  private deliverEditorText(text: string, request: EditorRequest, pending: Pending): void {
    if (this.options.session.state.activeFilePath === request.path) {
      try {
        const document = this.options.workspace.getDocument(request.path);
        const match = this.locateEditorRequest(request, redactSecrets(document.content, this.sensitive), document.version);
        if (match) {
          const safe = redactSecrets(text, this.sensitive).trim();
          const fullReplyInChat = Array.from(safe).length > 400;
          this.inlineHint(safe, document, match.line, { fullReplyInChat });
          this.replyToChat(safe, pending);
          return;
        }
      } catch { /* The chat can still display the answer when the anchor is unavailable. */ }
    }
    this.replyToChat(text, pending);
  }

  private offerStaleEditorPlan(plan: Extract<CoachDecision, { kind: 'EDIT' }>, pending: Pending, context: CoachContext, rejected = false): void {
    if (plan.workspaceVersion !== context.workspaceVersion ||
        !context.documents.some(doc => doc.path === plan.path && doc.version === plan.documentVersion)) {
      throw new CoachResponseRejected('EDITOR_SCOPE');
    }
    const { workspace } = this.options;
    const { locale } = context;
    const current = this.visibleEditorDocument(plan.path);
    const changed = workspace.workspaceVersion !== plan.workspaceVersion || (current && current.version !== plan.documentVersion);
    const explanation = locale === 'en'
      ? 'The file was not edited automatically. The proposed changes are below.'
      : 'Nie zmodyfikowano pliku automatycznie. Proponowane zmiany są poniżej.';
    this.replyToChat(explanation + '\n\n' + plan.purpose, pending);
    this.publishEditPreview(plan.steps, pending, locale);
    this.observedEffect('STALE_FALLBACK', pending);
    if (current && (changed || rejected)) {
      const request = pending.editorRequest;
      const anchor = request ? this.locateEditorRequest(request, redactSecrets(current.content, this.sensitive), current.version) : undefined;
      const line = anchor?.line ?? request?.line ?? context.view?.cursor?.line ?? plan.steps[0].range.startLine;
      const notice = changed
        ? (locale === 'en' ? 'The code changed while I was preparing this edit. The proposal is in chat.'
          : 'Kod zmienił się podczas przygotowywania edycji. Propozycja jest w czacie.')
        : (locale === 'en' ? 'The editor did not confirm it was ready. The proposal is in chat.'
          : 'Edytor nie potwierdził gotowości do zapisu. Propozycja jest w czacie.');
      this.inlineHint(notice, current, line, { fullReplyInChat: false });
    }
  }

  private publishEditPreview(steps: readonly TextEdit[], pending: Pending, locale: CoachContext['locale']): void {
    const change = locale === 'en' ? 'Change ' : 'Zmiana ';
    const removal = locale === 'en' ? ' · remove the selected range' : ' · usuń wskazany zakres';
    for (const [index, step] of steps.entries()) {
      const code = Array.from(redactSecrets(step.textBlock, this.sensitive));
      const heading = change + (index + 1) + ' · ' + step.range.startLine;
      if (!code.length) {
        this.replyToChat(heading + removal, pending);
        continue;
      }
      for (let offset = 0; offset < code.length; offset += 500) {
        const part = code.slice(offset, offset + 500).join('');
        const tildeFence = Math.max(3, ...Array.from(part.matchAll(/~{3,}/g), match => match[0].length + 1));
        const tickFence = Math.max(3, ...Array.from(part.matchAll(/`{3,}/g), match => match[0].length + 1));
        const fence = tildeFence <= tickFence ? '~'.repeat(tildeFence) : '`'.repeat(tickFence);
        this.replyToChat(heading + '\n\n' + fence + '\n' + part + '\n' + fence, pending);
      }
    }
  }

  private inlineHint(text: string, document: CoachContext['documents'][number] | undefined, line: number, editor?: { fullReplyInChat: boolean }): void {
    const fullReplyInChat = editor?.fullReplyInChat;
    if (!document) return;
    const characters = Array.from(redactSecrets(text, this.sensitive).trim());
    const safeText = fullReplyInChat ? characters.slice(0, 399).join('').trimEnd() + '…' : characters.slice(0, 400).join('');
    if (!safeText) return;
    const anchor = Math.min(line, document.content.split('\n').length);
    this.clearPointer();
    this.options.emit('COACH_HINT_BUBBLE', { id: randomUUID(), severity: 'NEUTRAL', text: safeText,
      ...(editor && { source: 'EDITOR_REQUEST' }), path: document.path, documentVersion: document.version, evidenceIds: [],
      ...(fullReplyInChat && { fullReplyInChat }),
      range: { startLine: anchor, startColumn: 1, endLine: anchor, endColumn: 1 } });
    this.observedEffect('DELIVERED');
    if (!editor) this.rememberReply(safeText);
  }

  private rememberReply(text: string): void {
    this.messages = recentCoachMessages([...this.messages,
      { messageId: randomUUID(), author: 'COACH', text, createdAt: new Date().toISOString() }], 20);
  }

  private async executeHistory(action: 'UNDO' | 'REDO', context: CoachContext, pending: Pending, generation: number,
      signal: AbortSignal): Promise<void> {
    const { workspace, session, emit } = this.options;
    const history = context.fileHistory;
    if (!history || pending.reason !== 'CHAT' || pending.message?.author !== 'STUDENT' ||
        requestedHistoryAction(pending.message.text) !== action) throw new CoachResponseRejected('EDITOR_SCOPE');
    const { path } = history;
    if (!isCoachWriteAllowed(path, workspace.settings)) throw new CoachResponseRejected('EDITOR_SCOPE');
    const messages = historyMessages[context.locale ?? 'pl'];
    if (!(action === 'UNDO' ? history.undo : history.redo)) {
      this.replyToChat(messages.missing, pending);
      return;
    }

    const requestId = randomUUID();
    const { purpose, completed } = messages[action];
    const ready = this.waitReady(requestId, context.workspaceVersion, signal);
    emit('CONTROL_PREPARE', { requestId, purpose, path, basedOnWorkspaceVersion: context.workspaceVersion });
    if (await ready !== 'READY' || !this.fresh(context, generation, signal) || session.state.activeFilePath !== path) {
      if (this.canDeliverChat(context, generation, signal))
        this.replyToChat(messages.rejected, pending);
      return;
    }
    const clientId = session.leaseClientId;
    if (!clientId) return;
    const applied = await this.commitHistory(action, history, context.workspaceVersion, clientId, signal);
    if (applied) this.observedEffect('APPLIED', pending);
    if (this.isCurrentAnalysis(generation, signal) && this.canDiscuss())
      this.replyToChat(applied ? completed + path + '.' : messages.rejected, pending);
  }

  private async commitHistory(action: 'UNDO' | 'REDO', history: NonNullable<CoachContext['fileHistory']>,
      workspaceVersion: number, clientId: string, signal: AbortSignal): Promise<boolean> {
    const { workspace, session, gate, emit } = this.options;
    const { path, documentVersion } = history;
    const id = randomUUID();
    const epoch = session.acquireCoach(id);
    this.owned = { id, epoch };
    try {
      await gate.changeHistory({ clientId, sessionId: session.state.sessionId, controlEpoch: epoch, actor: 'COACH',
        path, baseVersion: documentVersion, action }, () => {
        signal.throwIfAborted();
        if (session.state.activeFilePath !== path || workspace.workspaceVersion !== workspaceVersion)
          throw new AppError(409, 'HISTORY_OUTDATED', 'The active file changed before the history command.');
      }, document => emit('EXTERNAL_FILE_SYNC', { operation: 'UPDATED', historyAction: action, path, document, version: document.version,
        workspaceVersion: workspace.workspaceVersion }));
      return true;
    } catch (error) {
      if (error instanceof AppError && error.code === 'HISTORY_OUTDATED') return false;
      throw error;
    } finally {
      this.releaseOwned();
    }
  }

  private validateEditPlan(plan: Extract<CoachDecision, { kind: 'EDIT' }>, context: CoachContext): Document {
    const { workspace } = this.options;
    const sentDocument = context.documents.find(doc => doc.path === plan.path);
    if (!sentDocument || !isCoachWriteAllowed(plan.path, workspace.settings, context.taskEditPath) ||
      plan.workspaceVersion !== workspace.workspaceVersion || plan.workspaceVersion !== context.workspaceVersion)
      throw new Error('STALE_OR_FORBIDDEN_PLAN');
    const document = workspace.getDocument(plan.path);
    if (document.version !== plan.documentVersion || sentDocument.version !== plan.documentVersion || document.readOnly) throw new Error('STALE_DOCUMENT');
    // Reject the entire plan before CONTROL_PREPARE; never apply masked coordinates to raw bytes.
    if (sentDocument.content !== document.content) throw new Error('UNMAPPED_EDIT');
    // Check all sequential coordinates before taking control, but commit one step only after each ACK.
    let preview = document.content;
    for (const step of plan.steps) {
      if (redactSecrets(step.textBlock, this.sensitive) !== step.textBlock) throw new Error('SECRET_IN_EDIT');
      preview = applyTextEdit(preview, step);
    }
    return document;
  }

  private planStillCurrent(plan: Extract<CoachDecision, { kind: 'EDIT' }>, context: CoachContext,
      generation: number, signal: AbortSignal, request?: EditorRequest): boolean {
    if (!this.fresh(context, generation, signal, !!request)) return false;
    if (request && this.options.session.state.activeFilePath !== request.path) return false;
    return this.readDocumentIfAvailable(plan.path)?.version === plan.documentVersion;
  }

  /** Count saved steps after a chat edit or a file switch during an editor request. */
  private async executePlan(plan: Extract<CoachDecision, { kind: 'EDIT' }>, context: CoachContext, generation: number, signal: AbortSignal,
    request?: EditorRequest, offerInChat?: (rejected: boolean) => void): Promise<number | undefined> {
    const { session, emit } = this.options;
    if (request && session.getSession().activeFilePath !== request.path) return;
    let document: Document;
    try { document = this.validateEditPlan(plan, context); }
    catch (error) {
      if (!offerInChat || !(error instanceof AppError) || error.code !== 'WORKSPACE_BUSY') throw error;
      if (!signal.aborted) offerInChat(true);
      return;
    }
    const requestId = randomUUID();
    const explicitEditor = request !== undefined;
    const ready = this.waitReady(requestId, plan.workspaceVersion, signal, explicitEditor ? 'editor' : offerInChat ? 'chat' : undefined);
    emit('CONTROL_PREPARE', { requestId, purpose: redactSecrets(plan.purpose, this.sensitive), path: plan.path, basedOnWorkspaceVersion: plan.workspaceVersion });
    const readiness = await ready;
    if (readiness !== 'READY' || !this.planStillCurrent(plan, context, generation, signal, request)) {
      if (!signal.aborted) offerInChat?.(readiness !== 'READY');
      return;
    }
    const id = randomUUID();
    const epoch = session.acquireCoach(id, request?.path);
    this.owned = { id, epoch, explicitEditor };
    const lease = session.leaseClientId;
    if (!lease) throw new Error('LEASE_MISSING');
    const controlTimeoutMs = 10_000;
    const deadline = performance.now() + controlTimeoutMs;
    const cutoff = setTimeout(() => this.abort(), controlTimeoutMs);
    try {
      return await this.commitPlanSteps(plan, document, {id, epoch, lease, deadline, editorPath: request?.path, taskEditPath: context.taskEditPath}, generation, signal);
    } finally {
      clearTimeout(cutoff);
      this.releaseOwned();
    }
  }

  private async commitPlanSteps(plan: Extract<CoachDecision, { kind: 'EDIT' }>, document: Document,
      control: EditControl, generation: number, signal: AbortSignal): Promise<number | undefined> {
    const { workspace, session, gate, emit } = this.options;
    const { id, epoch, lease, deadline, editorPath } = control;
    const switchedFile = () => editorPath !== undefined && session.state.activeFilePath !== editorPath;
    let committed = 0;
    for (const step of plan.steps) {
      signal.throwIfAborted();
      if (switchedFile()) return committed;
      const state = session.getSession();
      if (performance.now() >= deadline || state.controlEpoch !== epoch || state.interventionId !== id ||
        state.writeOwner !== 'COACH' || !session.canCoachWrite(plan.path) ||
        session.leaseClientId !== lease || !isCoachWriteAllowed(plan.path, workspace.settings, control.taskEditPath)) throw new Error('CONTROL_REVOKED');
      const content = applyTextEdit(document.content, step);
      const before = document;
      const baseVersion = before.version;
      // Synchronous auth, disk validation and atomic rename happen before the render ACK.
      document = gate.write({ clientId: lease, sessionId: state.sessionId, controlEpoch: epoch, actor: 'COACH',
        path: plan.path, baseVersion, content }, control.taskEditPath);
      committed++;
      this.observedEffect('APPLIED');
      this.recordCoachEdit(before, document);
      const stepId = randomUUID();
      const remaining = Math.ceil(deadline - performance.now());
      const rendered = this.waitRendered(stepId, id, document.version, Math.min(2000, Math.max(1, remaining)), signal, switchedFile);
      emit('COACH_STEP_EDIT', { stepId, interventionId: id, controlEpoch: epoch, path: plan.path,
        baseVersion, version: document.version, workspaceVersion: workspace.workspaceVersion,
        range: step.range, textBlock: step.textBlock.replace(/\r\n?/g, '\n'), contentHash: document.contentHash });
      if (!await rendered) return !signal.aborted && switchedFile() ? committed : undefined;
    }
    await this.refreshFingerprint(generation, signal);
    if (editorPath === undefined) return committed;
  }

  private waitReady(requestId: string, version: number, signal: AbortSignal,
    editMode?: 'editor' | 'chat'): Promise<'READY' | 'REJECTED' | 'CANCELLED'> {
    return new Promise(resolve => {
      const finish = (result: 'READY' | 'REJECTED' | 'CANCELLED') => {
        clearTimeout(timer); signal.removeEventListener('abort', aborted);
        if (this.readyWaiter?.requestId === requestId) this.readyWaiter = null;
        resolve(result);
      };
      const aborted = () => finish('CANCELLED');
      const timer = setTimeout(() => { this.error('COACH_READY_TIMEOUT', 'Brak potwierdzenia CONTROL_READY w 1 s; anulowano pokaz.'); finish('CANCELLED'); }, 1000);
      this.readyWaiter = { requestId, editMode, accept: payload => finish(payload.ready && payload.workspaceVersion === version ? 'READY' : 'REJECTED') };
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }
  private waitRendered(stepId: string, interventionId: string, version: number, timeout: number, signal: AbortSignal,
      switchedFile: () => boolean): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (ok: boolean) => {
        clearTimeout(timer); signal.removeEventListener('abort', aborted);
        if (this.renderedWaiter?.stepId === stepId) this.renderedWaiter = null;
        resolve(ok);
      };
      const aborted = () => finish(false);
      const timer = setTimeout(() => {
        if (!switchedFile()) this.error('COACH_RENDER_TIMEOUT', 'Brak potwierdzenia STEP_RENDERED w wymaganym czasie; przerwano pokaz.');
        finish(false);
      }, timeout);
      this.renderedWaiter = { stepId, accept: payload => {
        if (payload.interventionId === interventionId && payload.documentVersion === version) finish(true);
      } };
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) finish(false);
    });
  }

  controlReady(payload: Ready): void {
    if (payload.requestId === this.readyWaiter?.requestId) this.readyWaiter.accept(payload);
  }
  stepRendered(payload: Rendered): void {
    if (payload.stepId === this.renderedWaiter?.stepId) this.renderedWaiter.accept(payload);
  }

  private recordCoachEdit(before: Document, after: Document): void {
    if (before.content === after.content) return;
    const { offset, removed, inserted } = patchBetween(before.content, after.content);
    const startLine = before.content.slice(0, offset).split('\n').length;
    this.recordIntervention('EDIT', after.path, {
      fromVersion: before.version, toVersion: after.version, startLine,
      endBeforeLine: startLine + removed.split('\n').length - 1,
      endAfterLine: startLine + inserted.split('\n').length - 1,
    });
  }

  private recordIntervention(kind: string, path: string | null, edit?: CoachContext['previousInterventions'][number]['edit']): void {
    this.interventions.push({ kind, path, workspaceVersion: this.options.workspace.workspaceVersion, edit });
    if (this.interventions.length > 20) this.interventions.shift();
  }

  private async remember(kind: string, path: string | null, generation: number, signal: AbortSignal): Promise<void> {
    this.recordIntervention(kind, path);
    await this.refreshFingerprint(generation, signal);
  }

  private async refreshFingerprint(generation: number, signal: AbortSignal): Promise<void> {
    if (this.explicitOnly) return;
    // Optional postdecision dedup uses the SAME admission, never an unguarded file read.
    // A failed/unavailable recomputation cannot undo an emitted decision or certify analysis.
    try {
      const read = this.contextReader(generation, signal, { reason: 'EDIT' });
      const context = this.options.readContext ? await this.options.readContext(read, signal) : read();
      if (this.fresh(context, generation, signal)) this.fingerprints.add(contextFingerprint(context));
    } catch { /* Skip only the optional fingerprint; no retry or successful context fabrication. */ }
  }
  private clearPointer(): void {
    if (!this.pointer) return;
    const pointer = this.pointer; this.pointer = null;
    this.options.emit('COACH_POINTER', { id: pointer.id, path: pointer.path, documentVersion: pointer.version, range: null, clear: true });
  }
  private error(code: string, message: string, requestId: string | null = null): void {
    this.options.emit('ERROR', { code, message, retryable: false, requestId, currentVersion: null });
  }
  private publishControl(): void {
    if (this.closed) return;
    const state = this.options.session.getSession();
    this.options.emit('CONTROL_STATE', { writeOwner: state.writeOwner, controlEpoch: state.controlEpoch, coachMode: state.coachMode,
      cooldownAfterVeto: state.cooldownAfterVeto, interventionId: state.interventionId, purpose: null });
  }
  private releaseOwned(): void {
    if (!this.owned) return;
    const owned = this.owned; this.owned = null;
    const state = this.options.session.getSession();
    if (state.interventionId === owned.id && state.controlEpoch === owned.epoch && state.writeOwner === 'COACH') this.options.session.releaseCoach();
  }
  private readonly onVeto = () => { this.abort(); };
  private readonly onInvalidate = (reason?: string) => {
    if (reason === 'PRESENCE') this.presenceChanged();
    else if (reason === 'EXTERNAL') this.onExternal();
    else this.abort();
  };
  private hasPendingOrActiveWork(): boolean {
    return !!(this.activeRequest || this.pending || this.editTimer || this.owned || this.readyWaiter);
  }

  private keepVisibleRequest(presence: Session['presence']): boolean {
    if (presence === 'HIDDEN') return false;
    if (presence === 'BLURRED' && (this.readyWaiter?.editMode === 'editor' || this.owned?.explicitEditor)) return true;
    if (this.owned || this.readyWaiter || !this.hasExplicitWork()) return false;
    if (presence === 'BLURRED' && this.chatAnalysis) this.chatAnalysis.lostFocus = true;
    return true;
  }
  presenceChanged(): void {
    const { presence, timer } = this.options.session.getSession();
    if (this.keepVisibleRequest(presence)) return;
    if (this.chatAnalysis && (presence === 'BLURRED' || presence === 'HIDDEN' && !timer.pauseOnHidden)) {
      this.chatAnalysis.lostFocus = true;
      this.clearDeferredEditorRequest();
      return;
    }
    if (presence === 'HIDDEN' && !this.explicitOnly && !this.editorRequest)
      this.editorRequest = this.activeRequest?.editorRequest;
    if (this.hasPendingOrActiveWork()) this.refreshAnalysis();
  }
  private readonly onState = () => {
    if (this.closed) return;
    const state = this.options.session.getSession();
    if (!this.options.workspace.settings.aiConsent || state.lifecycle === 'FINISHED' ||
        state.cooldownAfterVeto || state.coachMode === 'MUTED_MANUAL' ||
        (state.timer.manualPaused && this.activeRequest && !this.isExplicit(this.activeRequest)) ||
        (this.chatAnalysis && state.presence === 'HIDDEN' && state.timer.pauseOnHidden)) this.abort();
    else if (!this.active && this.canPump()) queueMicrotask(() => void this.pump());
  };
  private keepExternalAnalysis(change?: ExternalSync): boolean {
    if (this.owned) return false;
    if (this.explicitOnly && this.pending?.reason === 'CHAT') return true;
    const request = this.activeRequest?.editorRequest ?? this.editorRequest;
    if (request?.intent === 'EDIT' || this.chatAnalysis || this.readyWaiter?.editMode) return true;
    if (!request) return false;
    if (change?.path !== request.path) return true;
    if (!change.document) return false;
    const content = redactSecrets(change.document.content, this.sensitive);
    return editorRequestMatches(content, request.text, /\.py$/i.test(request.path)).length > 0;
  }
  private readonly onExternal = (change?: ExternalSync) => {
    this.clearPointer();
    // Keep an explicit answer while its question still exists. Write authority
    // stays tied to the original versions even if the answer can reach chat.
    if (this.keepExternalAnalysis(change)) return;
    const queued = this.editorRequest;
    if (change && this.activeRequest?.editorRequest?.path === change.path && queued && queued.path !== change.path)
      this.cancelAnalysis({ keepEditorDebounce: true });
    else this.abort();
  };
  private keepStudentRequest(): boolean {
    // CODE_CHANGED rebinds the request to the saved version or drops a removed comment.
    if (this.readyWaiter?.editMode || !this.owned && !this.readyWaiter &&
        (this.activeRequest?.editorRequest || this.editorRequest)) return true;
    if (!this.explicitOnly || !(this.chatAnalysis || this.pending?.reason === 'CHAT')) return false;
    this.clearDeferredEditorRequest();
    return true;
  }
  private readonly onChanged = (event: { path: string; actor: string }) => {
    if (this.pointer?.path === event.path) this.clearPointer();
    const { actor, path } = event;
    if (actor === 'COACH') return;
    if (actor === 'SETTINGS') {
      // Consent/policy changes revoke deferred work, never become an edit.
      this.abort();
      this.refreshAvailability();
      return;
    }
    if (actor === 'EXTERNAL' && this.keepExternalAnalysis()) return;
    if (actor === 'STUDENT' && this.keepStudentRequest()) return;
    if (this.explicitOnly) {
      if (this.hasPendingOrActiveWork()) this.abort();
      return;
    }
    // Only an explicit CHAT carries authorization that must be retried against
    // the new workspace. Passive EDIT work remains alive across student writes.
    if (this.pending?.reason === 'CHAT' || this.activeRequest?.reason === 'CHAT' ||
        this.pending?.editorRequest?.path === path) this.refreshAnalysis();
    this.trigger('EDIT');
  };

  private refreshAnalysis(): void {
    const chat = this.explicitOnly ? null : this.pending?.reason === 'CHAT' ? this.pending :
      this.activeRequest?.reason === 'CHAT' ? this.activeRequest : null;
    this.cancelAnalysis();
    if (this.explicitOnly) this.editorRequest = undefined;
    if (chat) this.pending = chat;
  }

  private clearDeferredEditorRequest(): void {
    this.editorRequest = undefined;
    if (this.pending?.reason === 'EDIT') this.pending = null;
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }
  }

  abort(): void {
    this.editorRequest = undefined;
    this.cancelAnalysis();
  }
  private cancelAnalysis({ keepEditorDebounce = false } = {}): void {
    this.generation++;
    this.chatAnalysis = null;
    this.pending = null;
    this.activeRequest = null;
    if (this.editTimer && !keepEditorDebounce) { clearTimeout(this.editTimer); this.editTimer = null; }
    this.controller?.abort();
    if (this.analysisTimer) { clearTimeout(this.analysisTimer); this.analysisTimer = null; }
    this.releaseOwned();
    this.clearPointer();
    // No waiting for AI on veto path. SessionController has already invalidated epoch.
    if (!this.closed && this.options.session.getSession().aiStatus === 'THINKING') this.setIdleStatus();
  }
  resetAttempt():void {
    this.abort();this.resetExerciseThread();this.lastRun=null;this.interventions.length=0;this.fingerprints.clear();
  }

  resetExerciseThread(): void {
    this.provider.resetExerciseThread?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort();
    this.options.session.off('veto', this.onVeto);
    this.options.session.off('invalidate', this.onInvalidate);
    this.options.session.off('state', this.onState);
    this.options.workspace.off('changed', this.onChanged);
    this.options.workspace.off('external', this.onExternal);
  }
}
