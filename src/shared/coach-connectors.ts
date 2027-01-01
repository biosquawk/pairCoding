export type CoachConnector = { id: string; label: string };
export type CoachConnectorsView = {
  options: CoachConnector[];
  activeId: string | null;
  pendingId: string | null;
};

export function isCoachConnectorsView(value: unknown): value is CoachConnectorsView {
  if (!value || typeof value !== 'object') return false;
  const { options, activeId, pendingId } = value as CoachConnectorsView;
  return Array.isArray(options) && options.length <= 8 && options.every(option =>
    option && typeof option.id === 'string' && typeof option.label === 'string') &&
    [activeId, pendingId].every(id => id === null || options.some(option => option.id === id));
}
