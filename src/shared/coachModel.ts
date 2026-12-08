export const coachModelTiers = ['auto', 'luna', 'terra', 'sol'] as const;
export type CoachModelTier = typeof coachModelTiers[number];

export function isCoachModelTier(value: unknown): value is CoachModelTier {
  return coachModelTiers.some(tier => tier === value);
}
