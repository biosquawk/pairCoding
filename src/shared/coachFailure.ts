import { enumeration, integer, object } from './schema-v2';

export const coachFailureCodes = [
  'COACH_CODEX_AUTH_REQUIRED', 'COACH_CODEX_MODEL_UNAVAILABLE', 'COACH_CODEX_START_FAILED',
  'COACH_CODEX_TIMEOUT', 'COACH_CODEX_INCOMPLETE', 'COACH_CODEX_INVALID_RESPONSE',
  'COACH_CODEX_AUDIT_FAILED', 'COACH_CODEX_CLEANUP_FAILED',
  'COACH_CODEX_UNEXPECTED_EVENT', 'COACH_CODEX_TOOL_EVENT', 'COACH_CONTEXT_UNAVAILABLE',
  'COACH_RESPONSE_REJECTED', 'PROVIDER_UNAVAILABLE',
  'COACH_CONNECTOR_AUTH_REQUIRED', 'COACH_CONNECTOR_MODEL_UNAVAILABLE', 'COACH_CONNECTOR_START_FAILED',
  'COACH_CONNECTOR_TIMEOUT', 'COACH_CONNECTOR_CLEANUP_FAILED', 'COACH_CONNECTOR_LIMIT', 'COACH_CONNECTOR_FAILED',
] as const;
export const coachHttpFailureCodes = [
  'COACH_HTTP_CONFIG', 'COACH_HTTP_AUTH', 'COACH_HTTP_LIMIT', 'COACH_HTTP_TIMEOUT',
  'COACH_HTTP_NETWORK', 'COACH_HTTP_INVALID', 'COACH_HTTP_TOO_LARGE',
] as const;

export type CoachFailureCode = typeof coachFailureCodes[number];
export type CoachFailure = { code: CoachFailureCode; exitCode?: number };

export const CoachFailureSchema = {
  ...object({ code: enumeration(...coachFailureCodes), exitCode: { ...integer(), maximum: 4294967295 } }),
  required: ['code'],
};
