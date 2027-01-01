import type { CoachFailure, CoachFailureCode } from '../../shared/coachFailure';
import type { CoachOutcome } from '../../shared/coach-observability';
import type { AiStatusReason } from '../../shared/protocol';
import { ClaudeFailure } from './ClaudeProvider';
import { CodexFailure } from './CodexProvider';
import { httpCoachFailure } from './OpenAiUrlCoachProvider';
import { Fault } from './transport';

type Failure = { outcome: CoachOutcome; telemetryCode: string; reason: AiStatusReason; diagnostic: CoachFailure };

export function providerFailure(error: unknown): Failure | undefined {
  if (error instanceof Fault) {
    const { outcome, code, reason } = httpCoachFailure(error);
    const diagnostic: CoachFailureCode = outcome === 'VALIDATION_REJECTED' ? 'COACH_RESPONSE_REJECTED' :
      error.code === 'TIMEOUT' ? 'COACH_CONNECTOR_TIMEOUT' : error.code === 'AUTH' ? 'COACH_CONNECTOR_AUTH_REQUIRED' :
      error.code === 'LIMIT' ? 'COACH_CONNECTOR_LIMIT' : 'PROVIDER_UNAVAILABLE';
    return {outcome, telemetryCode:code, reason, diagnostic:{code:diagnostic}};
  }
  if (error instanceof ClaudeFailure) {
    const timeout = error.code === 'TIMEOUT';
    const rejected = error.code === 'INVALID';
    const diagnostic: CoachFailureCode = rejected ? 'COACH_RESPONSE_REJECTED' : `COACH_CONNECTOR_${error.code as Exclude<ClaudeFailure['code'], 'INVALID'>}`;
    return {outcome:timeout ? 'TIMEOUT' : rejected ? 'VALIDATION_REJECTED' : 'PROVIDER_ERROR',
      telemetryCode:diagnostic, reason:timeout ? 'ANALYSIS_TIMEOUT' : 'PROVIDER_FAILURE', diagnostic:{code:diagnostic}};
  }
  if (!(error instanceof CodexFailure)) return;
  const { code } = error.diagnostic;
  const rejected = code === 'COACH_CODEX_INVALID_RESPONSE' || code === 'COACH_CODEX_TOOL_EVENT';
  const timeout = code === 'COACH_CODEX_TIMEOUT';
  const diagnostic: CoachFailureCode = rejected ? 'COACH_RESPONSE_REJECTED' : timeout ? 'COACH_CONNECTOR_TIMEOUT' :
    code === 'COACH_CODEX_AUTH_REQUIRED' ? 'COACH_CONNECTOR_AUTH_REQUIRED' :
    code === 'COACH_CODEX_MODEL_UNAVAILABLE' ? 'COACH_CONNECTOR_MODEL_UNAVAILABLE' :
    code === 'COACH_CODEX_START_FAILED' ? 'COACH_CONNECTOR_START_FAILED' :
    code === 'COACH_CODEX_CLEANUP_FAILED' ? 'COACH_CONNECTOR_CLEANUP_FAILED' : 'COACH_CONNECTOR_FAILED';
  return {outcome:timeout ? 'TIMEOUT' : rejected ? 'VALIDATION_REJECTED' : 'PROVIDER_ERROR',
    telemetryCode:code, reason:timeout ? 'ANALYSIS_TIMEOUT' : 'PROVIDER_FAILURE',
    diagnostic:{code:diagnostic}};
}
