import { randomUUID } from 'node:crypto';
import type { ChatEntry, CoachDecision, Run, Session } from '../shared/protocol';
import type { WorkspaceService } from './WorkspaceService';
import type { SessionController } from './SessionController';
import type { WriteGate } from './WriteGate';
import { viewOffsets } from './EditorView';
import { AppError } from './errors';
import { buildContext, contextFingerprint, isContextPathAllowed, isCoachWriteAllowed, redactSecrets } from './coach/context';
import type { CoachContext } from './coach/context';
import { applyTextEdit } from './coach/edits';
import { CoachResponseRejected, hasDirectMuteRequest } from './coach/authorization';
import { parseCoachDecision } from './coach/schema';
import { defaultCoachProvider } from './coach/provider';
import type { CoachProvider } from './coach/provider';
export type { CoachProvider } from './coach/provider';

export interface CoachOptions {
  workspace: WorkspaceService;
  session: SessionController;
  gate: WriteGate;
  emit: (type: string, payload: unknown) => void;
  onProposal: (decision: Extract<CoachDecision, { kind: 'PROPOSE' }>) => void;
  provider?: CoachProvider;
  /** Synchronous admission policy; omitted only by standalone adapters without a server transition. */
  canAnalyze?: () => boolean;
  /** Admit the full synchronous context read after the bound workspace/source capture releases. */
  readContext?: <T>(read: () => T, signal: AbortSignal) => Promise<T>;
  sensitiveValues?: readonly string[];
  restoredMessages?: readonly ChatEntry[];
  contextExtras?: () => Pick<CoachContext, 'locale'|'durableProject'>;
}
type Ready = { requestId: string; workspaceVersion: number; ready: boolean };
type Rendered = { stepId: string; interventionId: string; documentVersion: number };
type Pending = { reason: string; message?: ChatEntry };

/** Bounded coordinator. Provider outputs are data; only WriteGate can commit mutations. */
export class CoachAdapter {
  private readonly provider: CoachProvider;
  private readonly messages: ChatEntry[] = [];
  private readonly interventions: CoachContext['previousInterventions'] = [];
  private readonly sensitive: readonly string[];
  private readonly fingerprints = new Set<string>();
  private lastRun: Run | null = null;
  private active = false;
  private pending: Pending | null = null;
  private activeRequest: Pending | null = null;
  private editTimer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  private analysisTimer: ReturnType<typeof setTimeout> | null = null;
  private readyWaiter: { requestId: string; accept: (payload: Ready) => void } | null = null;
  private renderedWaiter: { stepId: string; accept: (payload: Rendered) => void } | null = null;
  private closed = false;
  private generation = 0;
  private owned: { id: string; epoch: number } | null = null;
  private pointer: { id: string; path: string; version: number } | null = null;
  private fallbackAnnounced = false;
  private locallyAvailable = false;
  private lastFailure?: Session['aiStatusReason'];

  constructor(private readonly options: CoachOptions) {
    this.messages.push(...structuredClone(options.restoredMessages?.slice(-100) ?? []));
    this.provider = options.provider ?? defaultCoachProvider();
    this.sensitive = [...(options.sensitiveValues ?? []), ...(process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY] : [])];
    options.session.on('veto', this.onVeto);
    options.session.on('invalidate', this.onVeto);
    options.session.on('state', this.onState);
    options.workspace.on('changed', this.onChanged);
    options.workspace.on('external', this.onExternal);
    this.refreshAvailability();
  }

  private setStatus(status: Session['aiStatus'], reason?: Session['aiStatusReason']): void {
    const state = this.options.session.state;
    if (state.aiStatus !== status || state.aiStatusReason !== reason) this.options.session.setAiStatus(status, reason);
  }

  private refreshAvailability(): void {
    if (this.options.workspace.settings.aiConsent && this.provider.mode !== 'LOCAL_FALLBACK')
      this.locallyAvailable = this.provider.locallyAvailable?.() ?? true;
    this.setIdleStatus();
  }

  private setIdleStatus(): void {
    if (!this.options.workspace.settings.aiConsent || this.provider.mode === 'LOCAL_FALLBACK') this.setStatus('OFF');
    else if (!this.locallyAvailable) this.setStatus('FAILED', 'PROVIDER_UNAVAILABLE');
    else if (this.lastFailure) this.setStatus('FAILED', this.lastFailure);
    else this.setStatus('READY'); // Admits a turn; authentication/service success is known only from a real response.
  }

  private failStatus(reason: NonNullable<Session['aiStatusReason']>): void {
    this.lastFailure = reason;
    this.setStatus('FAILED', reason);
  }

  private allowed(retryProvider = false): boolean {
    const { session, workspace } = this.options;
    return !this.closed && this.options.canAnalyze?.() !== false && workspace.settings.aiConsent && this.locallyAvailable &&
      session.canCoach(retryProvider);
  }

  private canPump(): boolean {
    return this.pending !== null && this.allowed(this.pending.reason === 'CHAT' && this.pending.message?.author === 'STUDENT');
  }

  trigger(reason: 'EDIT' | 'CHAT' | 'RUN' | 'START' | 'OVERTIME', message?: ChatEntry): void {
    // Admission precedes even fallback replies, status changes and deferred triggers.
    if (this.closed || this.options.canAnalyze?.() === false) return;
    if (message?.author === 'STUDENT' && !this.messages.some(item => item.messageId === message.messageId)) {
      this.messages.push(structuredClone(message));
      if (this.messages.length > 20) this.messages.shift();
    }
    const explicitChat = reason === 'CHAT' && message?.author === 'STUDENT';
    if (explicitChat) {
      // A newer explicit request revokes the old decision even when no file version changed.
      // Advance freshness generation and abort its waits, but keep active single-flight until
      // the actual provider settles; enqueue below retains only this latest message ID.
      this.abort();
      this.options.session.noteNewFact('CHAT');
    }
    if (this.editTimer) { clearTimeout(this.editTimer); this.editTimer = null; }
    if (!this.options.workspace.settings.aiConsent) { this.abort(); this.setStatus('OFF'); return; }
    if (this.provider.mode === 'LOCAL_FALLBACK') {
      this.setStatus('OFF');
      if (!this.fallbackAnnounced) {
        this.fallbackAnnounced = true;
        this.options.emit('CHAT_REPLY', { replyTo: message?.messageId ?? null,
          text: this.options.contextExtras?.().locale === 'en' ? 'AI coach disabled: no provider configured. The editor remains available; the local fallback does not analyze your code.' : 'Trener AI wyłączony: brak GEMINI_API_KEY. Edytor działa; lokalny fallback nie analizuje kodu ani nie udaje Gemini.' });
      }
      return;
    }
    if (this.options.session.state.aiStatus === 'OFF' ||
        this.options.session.state.aiStatus === 'FAILED' && explicitChat) this.refreshAvailability();
    if (!this.locallyAvailable || this.options.session.state.aiStatus === 'FAILED' && !explicitChat) return;
    const enqueue = () => {
      this.editTimer = null;
      // Explicit chat retains response/mute authorization while newer edits refresh its context.
      if (reason === 'CHAT' || this.pending?.reason !== 'CHAT') this.pending = { reason, message };
      void this.pump();
    };
    if (reason === 'EDIT') this.editTimer = setTimeout(enqueue, 350);
    else enqueue();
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

  private async pump(): Promise<void> {
    if (this.active || !this.pending || !this.canPump()) return;
    const pending = this.pending;
    this.pending = null;
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.active = true;
    this.activeRequest = pending;
    this.setStatus('THINKING');
    const analysisTimeout = setTimeout(() => {
      controller.abort();
      this.failStatus('ANALYSIS_TIMEOUT');
      this.error('COACH_ANALYSIS_TIMEOUT', 'Przekroczono limit 30 s analizy trenera. Edytor pozostaje dostępny.');
    }, 30000);
    this.analysisTimer = analysisTimeout;
    let capturing = true;
    try {
      // Singleflight/controller are claimed BEFORE the admission hook's first await.
      // Legacy callers still build synchronously here, inside this guarded lifecycle.
      const read = this.contextReader(generation, controller.signal);
      const context = this.options.readContext ? await this.options.readContext(read, controller.signal) : read();
      if (!this.fresh(context, generation, controller.signal)) return;
      context.trigger = { reason: pending.reason, messageId: pending.message?.messageId ?? null };
      const fingerprint = contextFingerprint(context);
      if (this.fingerprints.has(fingerprint)) return;
      this.fingerprints.add(fingerprint);
      if (this.fingerprints.size > 200) this.fingerprints.delete(this.fingerprints.values().next().value!);
      capturing = false;
      // Keep at most one actual provider invocation alive even if an injected provider ignores abort.
      const raw = await this.provider.decide(structuredClone(context), controller.signal);
      clearTimeout(analysisTimeout);
      if (!this.fresh(context, generation, controller.signal)) return;
      const decision = parseCoachDecision(raw);
      this.lastFailure = undefined;
      this.setStatus('READY');
      await this.applyDecision(decision, context, pending, generation, controller.signal);
    } catch (error) {
      // Never log provider error/message/body: these can include request content or keys.
      if (!controller.signal.aborted && generation === this.generation && !this.closed && this.options.canAnalyze?.() !== false) {
        this.failStatus(capturing ? 'CONTEXT_UNAVAILABLE' : 'PROVIDER_FAILURE');
        this.error(capturing ? 'COACH_CONTEXT_UNAVAILABLE' : 'COACH_RESPONSE_REJECTED', capturing ?
          'Kontekst trenera jest obecnie niedostępny; zachowano pracę w edytorze.' :
          error instanceof CoachResponseRejected ? error.safeMessage :
          'Odpowiedź trenera jest nieprawidłowa lub nieaktualna; zachowano pracę.');
      }
    } finally {
      clearTimeout(analysisTimeout);
      if (this.analysisTimer === analysisTimeout) this.analysisTimer = null;
      this.releaseOwned();
      this.publishControl(); // Also releases the frontend's CONTROL_PREPARE lock on timeout/rejection.
      if (this.controller === controller) this.controller = null;
      this.active = false;
      if (this.activeRequest === pending) this.activeRequest = null;
      if (!this.closed && this.options.session.getSession().aiStatus === 'THINKING') this.setIdleStatus();
      if (this.canPump()) queueMicrotask(() => void this.pump());
    }
  }

  private contextReader(generation: number, signal: AbortSignal): () => CoachContext {
    // Only freshness metadata is captured before admission, never files/messages/view/run.
    const epoch = this.options.session.getSession().controlEpoch;
    const version = this.options.workspace.workspaceVersion;
    return () => {
      signal.throwIfAborted();
      if (generation !== this.generation || !this.allowed() ||
          epoch !== this.options.session.getSession().controlEpoch || version !== this.options.workspace.workspaceVersion)
        throw new Error('COACH_CONTEXT_REVOKED');
      return {...buildContext(this.options.workspace, this.options.session.getSession(), this.messages,
        this.lastRun, this.interventions, this.sensitive, this.options.session.getEditorView()), ...this.options.contextExtras?.()};
    };
  }

  private fresh(context: CoachContext, generation: number, signal: AbortSignal): boolean {
    return !signal.aborted && generation === this.generation && this.allowed() &&
      context.controlEpoch === this.options.session.getSession().controlEpoch &&
      context.workspaceVersion === this.options.workspace.workspaceVersion;
  }

  private async applyDecision(decision: CoachDecision, context: CoachContext, pending: Pending, generation: number, signal: AbortSignal): Promise<void> {
    switch (decision.kind) {
      case 'SILENT': return;
      case 'REPLY': return this.replyToChat(decision.text, pending);
      case 'HINT': {
        const evidence = new Set(context.allowedEvidenceIds ?? []);
        if (decision.evidenceIds.some(id => !evidence.has(id))) throw new CoachResponseRejected('EVIDENCE');
        if (decision.path) {
          const document = context.documents.find(doc => doc.path === decision.path);
          if (!document) throw new Error('STALE_HINT');
          const source = this.options.workspace.getDocument(decision.path);
          if (document.version !== decision.documentVersion || source.version !== decision.documentVersion) throw new Error('STALE_HINT');
          // A redacted view is not a coordinate system for the original document.
          if (document.content !== source.content) throw new Error('UNMAPPED_HINT');
          if (decision.range) {
            try { viewOffsets(document.content, null, decision.range); }
            catch (error) {
              if (!(error instanceof AppError) || error.code !== 'INVALID_VIEW') throw error;
              // Keep a valid hint's text without pointing at invalid coordinates.
              this.clearPointer();
              return this.replyToChat(decision.text, pending);
            }
          }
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
        this.options.emit('COACH_HINT_BUBBLE', { id, ...hint, text: redactSecrets(hint.text, this.sensitive) });
        this.rememberReply(redactSecrets(hint.text, this.sensitive));
        await this.remember(decision.kind, decision.path, generation, signal);
        return;
      }
      case 'PROPOSE':
        if (decision.proposalKind === 'GENERATE_TESTS' || !context.allowedProposalKinds?.some(kind => kind === decision.proposalKind))
          throw new CoachResponseRejected('CAPABILITY');
        if (decision.paths.some(path => !isContextPathAllowed(path))) throw new Error('PROPOSAL_PATH_DENIED');
        this.options.onProposal({ ...decision, questionText: redactSecrets(decision.questionText, this.sensitive) });
        await this.remember(decision.kind, null, generation, signal);
        return;
      case 'MUTE': {
        const message = pending.message;
        // File text/provider cannot authorize mute. Only the current explicit chat request.
        if (pending.reason !== 'CHAT' || message?.author !== 'STUDENT' || context.trigger?.reason !== 'CHAT' ||
          message.messageId !== decision.sourceUserMessageId || context.trigger.messageId !== message.messageId ||
          !hasDirectMuteRequest(message.text)) throw new CoachResponseRejected('MUTE');
        this.options.session.mute(decision.durationSeconds);
        return;
      }
      case 'EDIT': return this.executePlan(decision, context, generation, signal);
    }
  }

  private replyToChat(text: string, pending: Pending): void {
    const safeText = redactSecrets(text, this.sensitive);
    this.options.emit('CHAT_REPLY', { replyTo: pending.message?.messageId ?? null, text: safeText });
    this.rememberReply(safeText);
  }

  private rememberReply(text: string): void {
    this.messages.push({ messageId: randomUUID(), author: 'COACH', text, createdAt: new Date().toISOString() });
    if (this.messages.length > 20) this.messages.shift();
  }

  private async executePlan(plan: Extract<CoachDecision, { kind: 'EDIT' }>, context: CoachContext, generation: number, signal: AbortSignal): Promise<void> {
    const { workspace, session, gate, emit } = this.options;
    if (!isCoachWriteAllowed(plan.path, workspace.settings) || !context.documents.some(doc => doc.path === plan.path) ||
      plan.workspaceVersion !== workspace.workspaceVersion || plan.workspaceVersion !== context.workspaceVersion) throw new Error('STALE_OR_FORBIDDEN_PLAN');
    let document = workspace.getDocument(plan.path);
    const sentDocument = context.documents.find(doc => doc.path === plan.path)!;
    if (document.version !== plan.documentVersion || sentDocument.version !== plan.documentVersion || document.readOnly) throw new Error('STALE_DOCUMENT');
    // Reject the entire plan before CONTROL_PREPARE; never apply masked coordinates to raw bytes.
    if (sentDocument.content !== document.content) throw new Error('UNMAPPED_EDIT');
    // Check all sequential coordinates before taking control, but commit one step only after each ACK.
    let preview = document.content;
    for (const step of plan.steps) {
      if (redactSecrets(step.textBlock, this.sensitive) !== step.textBlock) throw new Error('SECRET_IN_EDIT');
      preview = applyTextEdit(preview, step);
    }
    const requestId = randomUUID();
    const ready = this.waitReady(requestId, plan.workspaceVersion, signal);
    emit('CONTROL_PREPARE', { requestId, purpose: redactSecrets(plan.purpose, this.sensitive), path: plan.path, basedOnWorkspaceVersion: plan.workspaceVersion });
    if (!await ready || signal.aborted || !this.allowed() || workspace.workspaceVersion !== plan.workspaceVersion ||
      session.getSession().controlEpoch !== context.controlEpoch || workspace.getDocument(plan.path).version !== plan.documentVersion) return;
    const id = randomUUID();
    const epoch = session.acquireCoach(id);
    this.owned = { id, epoch };
    const lease = session.leaseClientId;
    if (!lease) throw new Error('LEASE_MISSING');
    const deadline = Date.now() + 10000;
    const cutoff = setTimeout(() => this.abort(), 10000);
    try {
      for (const step of plan.steps) {
        signal.throwIfAborted();
        const state = session.getSession();
        if (Date.now() >= deadline || state.controlEpoch !== epoch || state.interventionId !== id ||
          state.writeOwner !== 'COACH' || state.presence !== 'FOCUSED' || !workspace.settings.aiConsent ||
          session.leaseClientId !== lease || !isCoachWriteAllowed(plan.path, workspace.settings)) throw new Error('CONTROL_REVOKED');
        const content = applyTextEdit(document.content, step);
        const baseVersion = document.version;
        // Synchronous auth+disk validation+atomic rename: no await before commit.
        document = gate.write({ clientId: lease, sessionId: state.sessionId, controlEpoch: epoch, actor: 'COACH',
          path: plan.path, baseVersion, content });
        const stepId = randomUUID();
        const rendered = this.waitRendered(stepId, id, document.version, Math.min(2000, Math.max(1, deadline - Date.now())), signal);
        emit('COACH_STEP_EDIT', { stepId, interventionId: id, controlEpoch: epoch, path: plan.path,
          baseVersion, version: document.version, workspaceVersion: workspace.workspaceVersion,
          range: step.range, textBlock: step.textBlock.replace(/\r\n?/g, '\n'), contentHash: document.contentHash });
        if (!await rendered) return;
      }
      await this.remember('EDIT', plan.path, generation, signal);
    } finally {
      clearTimeout(cutoff);
      this.releaseOwned();
    }
  }

  private waitReady(requestId: string, version: number, signal: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (ok: boolean) => {
        clearTimeout(timer); signal.removeEventListener('abort', aborted);
        if (this.readyWaiter?.requestId === requestId) this.readyWaiter = null;
        resolve(ok);
      };
      const aborted = () => finish(false);
      const timer = setTimeout(() => { this.error('COACH_READY_TIMEOUT', 'Brak potwierdzenia CONTROL_READY w 1 s; anulowano pokaz.'); finish(false); }, 1000);
      this.readyWaiter = { requestId, accept: payload => finish(payload.ready && payload.workspaceVersion === version) };
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) finish(false);
    });
  }
  private waitRendered(stepId: string, interventionId: string, version: number, timeout: number, signal: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (ok: boolean) => {
        clearTimeout(timer); signal.removeEventListener('abort', aborted);
        if (this.renderedWaiter?.stepId === stepId) this.renderedWaiter = null;
        resolve(ok);
      };
      const aborted = () => finish(false);
      const timer = setTimeout(() => { this.error('COACH_RENDER_TIMEOUT', 'Brak potwierdzenia STEP_RENDERED w wymaganym czasie; przerwano pokaz.'); finish(false); }, timeout);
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

  private async remember(kind: string, path: string | null, generation: number, signal: AbortSignal): Promise<void> {
    this.interventions.push({ kind, path, workspaceVersion: this.options.workspace.workspaceVersion });
    if (this.interventions.length > 20) this.interventions.shift();
    // Optional postdecision dedup uses the SAME admission, never an unguarded file read.
    // A failed/unavailable recomputation cannot undo an emitted decision or certify analysis.
    try {
      const read = this.contextReader(generation, signal);
      const context = this.options.readContext ? await this.options.readContext(read, signal) : read();
      if (this.fresh(context, generation, signal)) this.fingerprints.add(contextFingerprint(context));
    } catch { /* Skip only the optional fingerprint; no retry or successful context fabrication. */ }
  }
  private clearPointer(): void {
    if (!this.pointer) return;
    const pointer = this.pointer; this.pointer = null;
    this.options.emit('COACH_POINTER', { id: pointer.id, path: pointer.path, documentVersion: pointer.version, range: null, clear: true });
  }
  private error(code: string, message: string): void {
    this.options.emit('ERROR', { code, message, retryable: false, requestId: null, currentVersion: null });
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
  private readonly onState = () => {
    if (this.closed) return;
    const state = this.options.session.getSession();
    if (!this.options.workspace.settings.aiConsent || state.lifecycle !== 'RUNNING' || state.presence !== 'FOCUSED' ||
        state.cooldownAfterVeto || state.timer.manualPaused || state.coachMode === 'MUTED_MANUAL') this.abort();
    else if (this.pending && !this.active) queueMicrotask(() => void this.pump());
  };
  private readonly onExternal = () => { this.clearPointer(); this.abort(); };
  private readonly onChanged = (event: { path: string; actor: string }) => {
    if (this.pointer?.path === event.path) this.clearPointer();
    if (event.actor === 'SETTINGS') {
      // The durable SAVE updates policy and version before this event. Never
      // treat opt-in as an edit or automatically send project context.
      this.abort();
      this.refreshAvailability();
      return;
    }
    if (event.actor !== 'COACH') {
      // Refresh code, not chat authorization. Full invalidation paths still discard both.
      const chat = this.pending?.reason === 'CHAT' ? this.pending :
        this.activeRequest?.reason === 'CHAT' ? this.activeRequest : null;
      this.abort();
      if (chat && this.allowed()) this.pending = chat;
      this.trigger('EDIT');
    }
  };

  abort(): void {
    this.generation++;
    this.pending = null;
    this.activeRequest = null;
    if (this.editTimer) { clearTimeout(this.editTimer); this.editTimer = null; }
    this.controller?.abort();
    if (this.analysisTimer) { clearTimeout(this.analysisTimer); this.analysisTimer = null; }
    this.releaseOwned();
    this.clearPointer();
    // No waiting for AI on veto path. SessionController has already invalidated epoch.
    if (!this.closed && this.options.session.getSession().aiStatus === 'THINKING') this.setIdleStatus();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort();
    this.options.session.off('veto', this.onVeto);
    this.options.session.off('invalidate', this.onVeto);
    this.options.session.off('state', this.onState);
    this.options.workspace.off('changed', this.onChanged);
    this.options.workspace.off('external', this.onExternal);
  }
}
