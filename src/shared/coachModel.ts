export const coachModelTiers = ['auto', 'luna', 'terra', 'sol'] as const;
export type LegacyCoachModelTier = typeof coachModelTiers[number];
export type CoachModelTier = string;
export type CoachModelOption = { id: CoachModelTier; label: string; highlight?: { pl: string; en: string } };

export function isCoachModelTier(value: unknown): value is CoachModelTier {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value);
}

export function isLegacyCoachModelTier(value: unknown): value is LegacyCoachModelTier {
  return coachModelTiers.some(tier => tier === value);
}
