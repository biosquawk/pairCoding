export const EDIT_HISTORY_LIMIT = 20;
export type EditHistoryAction = 'UNDO' | 'REDO';

export interface EditHistoryStatus {
  path: string;
  documentVersion: number;
  undo: number;
  redo: number;
}

export interface EditHistoryRequest {
  requestId: string;
  clientId: string;
  sessionId: string;
  controlEpoch: number;
  path: string;
  documentVersion: number;
  action: EditHistoryAction;
}
