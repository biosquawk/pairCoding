# ROOT — smoke świeżego ZIP na Windows (PRZYGOTOWANIE / NOT_FINAL)

**Status procedury: PREPARED, wykonanie NOT_RUN.** Finalny SHA i zaufany hash
ZIP/manifestu dostarczy K po integracji. Nie uruchamiaj tej procedury ze starej
bazy e7c4a2b bez clean/G3. Nie uruchamiaj ponownie 29 modułowych testów ani G1/G2
lub AC027. Ten smoke sprawdza wyłącznie instalację **wydawanego ZIP-u**; nie
zastępuje końcowej macierzy AC, testów crash/recovery ani realnego Gemini.

## 1. Tożsamość, nowy katalog, instalacja

Użyj Windows Node/npm/Edge, nie WSL node_modules. K przekazuje jednocześnie:
pełny SHA, packageId, ZIP, manifest.json, SHA256SUMS i zaufane hashe przez
kanał dostawy. W zwykłym PowerShell wykonaj sekcję2 `windows-start.md`:
porównanie SHA i hashów → Expand-Archive do **nieistniejącego** katalogu →
weryfikacja wszystkich plików manifestu → `npm.cmd ci` → typecheck → build.
Dopisz kontrolę `npm.cmd run clean` po ci, **przed** build; sprawdź, że usuwa
wyłącznie zadeklarowane wyniki build, nie workspace/data. Nie usuwaj katalogu
poprzedniej próby. Pierwszy błąd kończy próbę, zapisz exit code i zachowaj dowody.

- Nie używaj git clone, importów z worktree, symlinków do src ani node_modules.
- Zapisz Windows build, CPU/RAM, node/npm, exactSHA, ID i SHA256 paczki,
  źródłowy katalog dostawy; hash package.json/lock przed i po `npm ci`.
- Jeśli instalacja nie powiedzie się, nie stosuj `--force`, pomijania scripts,
  kopiowania natywnych binary lub usuwania lockfile, by uzyskać PASS.

## 2. Start i rzeczywisty API (dwa okna PowerShell)

W oknie A wykonaj sekcję3 `windows-start.md`, tworząc nowe, jawnie syntetyczne
workspace/data i challenge.md, ustawiając NODE_ENV=development. Wejdź do
wypakowanego `$app` i wykonaj `npm.cmd start`. Zapisz PID własnego procesu
oraz wersję i exit po zakończeniu, bez sekretów. Nie uruchamiaj drugiego serwera.

W oknie B sprawdź właściciela listenera, a potem realny HTTP (bez transcriptu,
bez wypisywania bootstrapu/tokenów/headerów). Odpowiedzi dotyczą pustego fixture,
nie prywatnego projektu. Uzupełnij `$expectedRoot` dokładną ścieżką z okna A.

```powershell
$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8080'
$expectedRoot = 'C:\PairCoach\workspaces\pierwsze-zadanie'
Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8080 -State Listen |
    Select-Object LocalAddress, LocalPort, OwningProcess
if ((Invoke-WebRequest $base -UseBasicParsing).StatusCode -ne 200) { throw 'UI HTTP FAIL' }
# Skoreluj OwningProcess z własnym npm/tsx/node; istniejący obcy proces = STOP próby.
$bootstrap = Invoke-RestMethod "$base/dev/bootstrap"
$auth = @{ Authorization = ('Bearer ' + $bootstrap.token) }
try {
    $project = Invoke-RestMethod "$base/api/project" -Headers $auth
    $session = Invoke-RestMethod "$base/api/session" -Headers $auth
    $document = Invoke-RestMethod "$base/api/file?path=challenge.md" -Headers $auth
    if ($project.rootPath -ne $expectedRoot) { throw 'Niewłaściwy workspace' }
    if (-not $session.sessionId -or $document.path -ne 'challenge.md' -or
        -not $document.content.Contains('Pierwsze zadanie')) { throw 'API dane FAIL' }
    'API project/session/file: PASS (token i odpowiedzi nie są logowane)'
} finally {
    Remove-Variable bootstrap, auth -ErrorAction SilentlyContinue
}
```

Odrębnie wywołaj `/api/session` **bez Bearer**: oczekiwane 401. Inny wynik
nie jest PASS auth. Nie otwieraj `/dev/bootstrap` do kopiowania treści.
Nie ma osobnego `/health`; HTTP200 jest tylko jednym z wymaganych dowodów.

## 3. Realny GUI na tym samym procesie i danych

1. Otwórz `http://127.0.0.1:8080/` w Edge (bez mock=1). Poczekaj na LIVE
   i widoczne challenge.md. Utwórz w GUI `solution.js`, wpisz
   `console.log('PairCoach ZIP smoke');`. Poczekaj na autosave/ACK i porównaj
   dokładne bajty rzeczywistego pliku w workspace. Zapisz wynik, nie tylko screenshot.
2. W GUI zatwierdź RUN_MAIN z `windows-start.md` §6, zachowując dokładne
   executable/args/cwd. Kliknij **Run Main**: właściwy output, zakończenie,
   exit0, testOutcome NOT_APPLICABLE dla RUN_MAIN; dla RUN_TESTS
   z `testReportFormat: "NONE"` lub przy braku świeżego raportu — UNKNOWN. Zapisz runId/status/exit/wynik, bez
   pełnego prywatnego stdout. Potem krótkie własne uruchomienie timer i **Stop**.
3. Na finalnym G3 potwierdź utworzenie snapshotu przez odebrany cykl sesji;
   w ustawieniach wybierz kopię i **Przywróć**, zaakceptuj propozycję. Porównaj
   rzeczywiste pliki oraz backup stanu sprzed restore. Zapisz snapshotId,
   backupId i wynik; brak kopii/503/pending = FAIL lub NOT_RUN, nigdy PASS.
   Dokładny trigger capture/lokalizacje dopasuje P4/K po odczycie finalnego kodu.
4. **🏁 Zakończ**, wybierz powód i potwierdź; odnotuj PENDING→READY lub FAILED.
   Przy FAILED naciśnij **Ponów generowanie raportu**, zapisz odrębny wynik.
   Potwierdź utrwalone fakty i raport, nie sam exit procesu. Brak realnego AI
   oznacz osobno NOT_RUN, a nie READY Gemini. Nie używaj DevSimulatorBar.
5. Zamknij własny serwer Ctrl+C, potwierdź zniknięcie własnego listenera/procesu.
   Uruchom ponownie **te same** dane. Sprawdź udokumentowany finalny stan
   snapshotów/raportu/recovery. Nie czyść dzienników. Ten zwykły restart nie
   udowadnia SIGKILL-in-flight/process-tree ani całego G3.

## 4. Zapis wyniku i rollback

Każdy krok: komenda/akcja, cwd, exactSHA+packageId, środowisko, czas, exit lub
status API/GUI, obserwacja i PASS/FAIL/NOT_RUN. Oddziel: source ZIP, npm ci,
build, start, healthy API/GUI, Run, Stop, Snapshot, Report, restart, Gemini.
Zapisz istniejące ścieżki dowodów poza instalacją, bez tokenu i kluczy. Zachowaj
niezmienione pliki źródłowe oraz odrębne workspace/data. Nie publikuj do
AKTUALNE_DLA_KLIENTA przed niezależnym odbiorem K i uprawnieniem publikacji.

Przed użyciem ważnych danych: kopia starej instalacji+ZIP/manifest i osobna
kopia workspace+data po zatrzymaniu. Przy niepowodzeniu zatrzymaj tylko własny
nowy proces, zachowaj nowe dane/drafty, wróć do starej instalacji z jej zgodną
kopią danych. Nie nadpisuj nowszej pracy starszą. Brak dowodu zgodności formatu
= brak automatycznego downgrade danych. Nie powtarzaj nieznanego zapisu bez
odczytu uzgodnienia stanu. Kontener/digest: N/A.
