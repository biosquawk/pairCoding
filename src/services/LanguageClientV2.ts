import type { AcceptanceState, CompleteRequest, CompleteResult, DiagnosticsResult, DocumentStamp, LanguageClientMessage, LanguageView, OpenOrChange } from '../shared/language-v2';
import { validateDocumentStamp } from '../shared/validation-v2';

export interface LanguageClientV2Dependencies {
  /** The existing authenticated ordered session transport; this class never opens a socket. */
  send(message: LanguageClientMessage): void;
  identity(): { sessionId: string; clientId: string; connectionGeneration: string } | null;
  current(path: string): Readonly<AcceptanceState> | null;
  /** Synchronous hash of actual normalized current model bytes, supplied by model authority. */
  contentSha256(content: string): string;
  /** Verify authenticated analysis generation/source and the ordered save-transaction proof for ACK aliases.
   * A public saveReceiptId is never proof; no ACK/file-write endpoint is called here. */
  verifyDiagnostics(result: Readonly<DiagnosticsResult>, current: Readonly<AcceptanceState>): boolean;
  messageId(): string;
  /** Synchronously hide/invalidate the public acceptance widget before any send/await. */
  invalidate(reason: string): void;
}
export type LanguageClientV2Event =
  | { type: 'completion'; result: CompleteResult }
  | { type: 'diagnostics'; result: DiagnosticsResult }
  | { type: 'status'; view: LanguageView }
  | { type: 'clear'; reason: string };
const copy = <T,>(v: T): T => structuredClone(v);
export function sameDocumentStamp(a: Readonly<DocumentStamp>, b: Readonly<DocumentStamp>): boolean {
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => a[k as keyof DocumentStamp] === b[k as keyof DocumentStamp]);
}
/** Compatibility for the retired remote protocol. Only local invalidation survives.
 * Lightweight completion and diagnostics run in MonacoLspBridge. */
export class LanguageClientV2 {
  private listeners = new Set<(event: LanguageClientV2Event) => void>();
  private connection: string | null = null;
  private disposed = false;
  constructor(private readonly dependencies: LanguageClientV2Dependencies) {}
  subscribe(listener: (event: LanguageClientV2Event) => void): () => void {
    this.listeners.add(listener); return () => this.listeners.delete(listener);
  }
  current(path: string): Readonly<AcceptanceState> | null { return this.dependencies.current(path); }
  private emit(event: LanguageClientV2Event) { for (const listener of this.listeners) listener(copy(event)); }
  private authority(stamp: DocumentStamp): Readonly<AcceptanceState> | null {
    const id = this.dependencies.identity(), a = this.current(stamp.path);
    if (this.disposed || !id || !a || !validateDocumentStamp(stamp) || id.sessionId !== stamp.sessionId ||
      id.connectionGeneration !== stamp.connectionGeneration || !a.connected || !a.synced ||
      !sameDocumentStamp(a.stamp, stamp) || /\r\n/.test(a.content) || this.dependencies.contentSha256(a.content) !== stamp.contentSha256) return null;
    return a;
  }

  private syncConnection() {
    const connection = this.dependencies.identity()?.connectionGeneration ?? null;
    if (connection !== this.connection) {
      this.connection = connection;
      this.invalidate('CONNECTION_CHANGED');
    }
  }
  open(change: OpenOrChange): boolean { return this.change(change); }
  change(change: OpenOrChange): boolean {
    this.syncConnection();
    const current = this.authority(change.stamp);
    if (current && current.content === change.content) this.invalidate('MODEL_CHANGED');
    return false;
  }
  complete(_request: CompleteRequest): boolean {
    this.syncConnection();
    return false;
  }
  cancel(): void { /* No remote requests are queued. */ }
  invalidate(reason: string): void {
    this.dependencies.invalidate(reason);
    this.emit({ type: 'clear', reason });
  }
  close(_stamp: DocumentStamp): boolean {
    this.invalidate('MODEL_CLOSED');
    return false;
  }
  receive(_input: unknown): boolean {
    this.syncConnection();
    return false;
  }
  dispose(): void { this.invalidate('DISPOSED'); this.disposed = true; this.listeners.clear(); }
}
