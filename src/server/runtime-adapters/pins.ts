import type { ExecutionPlan } from '../execution/ports';

type RuntimePins = Pick<ExecutionPlan, 'profile' | 'ownership' | 'input' | 'lockedImage'>;
const requiredTools = {
  node: ['node'], typescript: ['node', 'typescript'], python: ['node', 'python', 'pytest'],
  'java-maven': ['node', 'java', 'javac', 'maven'],
};

export const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const imageHash = (value: unknown) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);

export function matchesImage({ profile, ownership, input, lockedImage }: RuntimePins): boolean {
  return ownership.runId === input.identity.runId &&
    ownership.profileId === profile.id && input.identity.profileId === profile.id &&
    lockedImage.key === profile.imageLockKey && lockedImage.imageId === ownership.imageId &&
    imageHash(lockedImage.imageId) && imageHash(lockedImage.digest);
}

export function matchesTools({ profile, lockedImage }: RuntimePins): boolean {
  const expected = profile.expectedTools;
  return Array.isArray(expected) && Array.isArray(lockedImage.tools) &&
    requiredTools[profile.adapterFamily].every(name => expected.some(t => t.name === name)) &&
    expected.every(t => lockedImage.tools.some(actual => actual.name === t.name && actual.version === t.version));
}
