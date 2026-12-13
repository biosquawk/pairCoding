import type { ClientState } from '../services/liveTypes';
import type { Capabilities } from '../types/paircoach';

export const checkingReadiness = 'Trwa sprawdzanie środowiska. Możesz dalej pisać.';

// Only the Run controls use these reasons. Stop remains available for an owned process.
export function runBlockReason({transportMode, isOffline, runtime, fileConflict, writeOwner}: ClientState) {
  if (transportMode !== 'LIVE_BACKEND') return;
  if (isOffline) return 'Połącz się ponownie, aby uruchomić program lub testy.';
  if (runtime?.reconciliationRequired) return 'Sprawdź wynik poprzedniej operacji w panelu środowiska.';
  if (fileConflict) return 'Rozstrzygnij konflikt zapisu pliku przed uruchomieniem.';
  if (writeOwner !== 'STUDENT') return 'Poczekaj na odzyskanie edytora lub przerwij trenerowi.';
  if (runtime?.maintenance?.blocked) return 'Sprawdź stan przygotowania w panelu środowiska.';
  if (runtime?.pending) return 'Poczekaj na zakończenie bieżącej operacji środowiska.';
}

export function headerCapabilities({capabilities, runtime}: ClientState, reason?: string): Capabilities {
  if (reason) return {...capabilities, canRunMain:false, canRunTests:false, runMainReason:reason, runTestsReason:reason};
  const modes = runtime?.execution?.modes;
  if (!modes) return capabilities;
  return {...capabilities,
    runMainReason:modes.RUN_MAIN.problem?.code === 'RUNTIME_READINESS_PENDING' ? checkingReadiness : capabilities.runMainReason,
    runTestsReason:modes.RUN_TESTS.problem?.code === 'RUNTIME_READINESS_PENDING' ? checkingReadiness : capabilities.runTestsReason};
}
