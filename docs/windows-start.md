# PairCoach v3 — Windows, instrukcja DRAFT

**PRZYGOTOWANIE / NOT_FINAL — nie jest to odebrane wydanie.** Baza P4:
`e7c4a2bb3a45a44dc2e6931fa6d83f6092f3e797`. Finalny zintegrowany SHA: **PENDING**.
Ta baza nie zawiera finalnego G3 ani `scripts/clean.mjs`. Helper celowo odmówi
jej spakowania, dopóki K nie zintegruje odebranej zależności runtime03fcf6d.
Sekcja6 opisuje docelowy normalny GUI na podstawie obecnego kontraktu integracji,
nie obserwację z tej bazy. Windows/PowerShell/ZIP start, Run/Snapshot/Report
całego produktu: **NOT_RUN w tej dostawie**. Po integracji instrukcja i paczka
muszą być dopasowane do rzeczywistego SHA oraz sprawdzone przez ROOT zgodnie
z `windows-zip-smoke.md`. Nie publikuj przygotowania jako wydania klienta.

## 1. Skąd wziąć paczkę

Obecnie nie ma zatwierdzonego finalnego ZIP-u. Kandydaty i ich dokładne
lokalizacje są wymienione w `delivery.md` dostawy P4:

`\\wsl.localhost\Ubuntu\home\darulec\dev\codex_prjects\projects\software_dev_2\Desks\SharedDesk\deliveries\_drafts\P4\paircoach-v3\windows-release-prep\delivery.md`

To draft techniczny, nie lokalizacja wydania klienta. Przy odbiorze potrzebujesz
trzech plików z **jednego katalogu**: `paircoach-v3-PREPARATION-NOT_FINAL-<pełnySHA>.zip`,
`manifest.json` i `SHA256SUMS`. Commit w manifest musi być równy SHA wskazanemu
przez K do konkretnej próby, a nie dowolnemu najnowszemu HEAD. Nie stosuj starego
modułowego ZIP-u Runner/Report jako kompletnego serwera. Hash potwierdza bajty,
nie działanie produktu ani zaufanie do nadawcy.

## 2. Wymagania i rozpakowanie (PowerShell)

Windows, zwykłe konto użytkownika, PowerShell 5.1 lub 7, Node.js z npm
(wymaganie repo: **>=22.22.0**, przygotowanie P4: Node22.22.2/npm10.9.7 na WSL;
w poprzednich oddzielnych próbach operatora był Windows Node25.6.1), Edge/Chrome.
Nie potrzebujesz Dockera, Maven ani Pythona do samego edytora. Internet jest
potrzebny dla `npm ci` i opcjonalnego Gemini. Nie kopiuj `node_modules` z WSL.

Skopiuj trzy pliki do `C:\PairCoach\incoming` (utwórz ten folder w Eksploratorze),
otwórz PowerShell, następnie:

```powershell
$ErrorActionPreference = 'Stop'
Set-Location 'C:\PairCoach\incoming'
$manifest = Get-Content .\manifest.json -Raw | ConvertFrom-Json
$zip = Join-Path (Get-Location) $manifest.archive.name
if ((Get-FileHash $zip -Algorithm SHA256).Hash.ToLower() -ne $manifest.archive.sha256) { throw 'Niezgodny ZIP — nie instaluj' }
# Porównaj także manifest.json z SHA256SUMS i zaufanym hashem dostawy K.
$manifestHash = (Get-FileHash .\manifest.json -Algorithm SHA256).Hash.ToLower()
if (-not ((Get-Content .\SHA256SUMS) -contains "$manifestHash  manifest.json")) { throw 'Niezgodny manifest' }
$destination = Join-Path 'C:\PairCoach' ('install-' + $manifest.sourceCommit)
if (Test-Path $destination) { throw 'Katalog już istnieje — nie nadpisuj instalacji/danych' }
Expand-Archive -LiteralPath $zip -DestinationPath $destination
$app = Join-Path $destination $manifest.packageId
Set-Location $app
foreach ($file in $manifest.files) {
    $actual = (Get-FileHash -LiteralPath (Join-Path $app $file.path) -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $file.sha256) { throw ('Niezgodny plik: ' + $file.path) }
}
node --version
npm.cmd --version
npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci nie powiodło się; zachowaj komunikat, nie używaj --force' }
npm.cmd run typecheck
if ($LASTEXITCODE -ne 0) { throw 'Typecheck FAIL — nie przechodź do odbioru' }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Build FAIL — nie uruchamiaj jako gotowego produktu' }
```

Używamy istniejących scripts w `package.json`. `build` tworzy frontend `dist/`,
**nie** kompiluje backendu do samodzielnego EXE; `start` uruchamia TS przez `tsx`.
Nie używaj `npm ci --omit=dev`: także start/build wymagają devDependencies.
`npm run clean` wymaga `scripts/clean.mjs` w ZIP; helper wymusza jego obecność.
Helper pochodzi z odebranej zależności runtime
`03fcf6ddaae55b5b82e28f4cf49465f55e8b09e1`, nie z nowej implementacji. Usuwa
wyłącznie katalog dist przy instalacji, odmawia symlink/junction/pliku zamiast
katalogu; nie kasuje dowodów i recovery. W finalnej paczce sprawdź te same bajty,
uruchamiając clean **przed build**,
a nie przy pracującym serwerze. Nie jest to sposób kasowania sesji lub recovery.
ZIP zawiera śledzone **źródła** testów i helper/config/fixture, nie raw QA,
sekrety, node_modules ani gotowe dist. `npm test` uruchamia testy Node (*.test.ts),
nie kampanię browser Playwright; ta wymaga osobnej komendy, browsera i konfiguracji.
Smoke ZIP nie uruchamia ponownie historycznych kampanii. Listę wszystkich npm
scripts, wejść i warunków sprawdź w `manifest.commands` oraz windows-package.md.

## 3. Własny workspace i trwałe dane

Kod aplikacji, **folder zadania** oraz **dane sesji** to trzy różne lokalizacje.
W następnym bloku tworzysz nowe, puste zadanie — nie wskazuj na katalog aplikacji.
W istniejącym projekcie najpierw wykonaj osobną kopię jego plików.

```powershell
$workspace = 'C:\PairCoach\workspaces\pierwsze-zadanie'
$data = 'C:\PairCoach\data\pierwsze-zadanie'
if (Test-Path $workspace) { throw 'Workspace istnieje — użyj nowej nazwy lub świadomie wybierz istniejącą kopię zadania' }
New-Item -ItemType Directory -Path $workspace | Out-Null
New-Item -ItemType Directory -Path $data -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $workspace 'challenge.md'), '# Pierwsze zadanie: napisz funkcję sumującą dwie liczby.', (New-Object Text.UTF8Encoding($false)))
$env:PAIRCOACH_WORKSPACE_DIR = $workspace
$env:PAIRCOACH_DATA_DIR = $data
# Obecny standardowy CLI korzysta z lokalnego bootstrapu deweloperskiego.
$env:NODE_ENV = 'development'
npm.cmd start
```

Zachowaj okno serwera otwarte. Oczekiwany komunikat wskazuje
`http://127.0.0.1:8080`, bez tokenu. Otwórz ten adres w jednej karcie
Edge/Chrome. UI jest serwowane z `dist/` przez ten sam serwer. Nie otwieraj
`index.html` przez `file://`. `npm run preview` to nie backend. Alternatywne
`npm run dev:full` uruchamia backend8080 + Vite3000; dla tej instrukcji wystarcza
zbudowane UI na8080. Port nie jest dowolnym parametrem CLI. Nie zwalniaj go
przez zabijanie przypadkowego procesu; sprawdź właściciela konfliktu.

Przy kolejnym uruchomieniu ustaw **te same** workspace/data i `NODE_ENV` w nowym
PowerShell, wejdź do `$app`, a potem `npm.cmd start`; nie twórz ponownie pliku
zadania. Aplikacja dopisuje do data podkatalog SHA256 pełnej ścieżki workspace
(pierwsze24 znaki). Zmiana lub przeniesienie workspace może oznaczać inny katalog
danych. Domyślnie bez zmiennych: workspace w TEMP ze starterem, data pod
`%LOCALAPPDATA%\PairCoach\sessions` (fallback katalog domowy). Nie polegaj na
TEMP dla ważnej pracy. Ustawienia w tej bazie inicjują się na nowo, w tym zgoda
AI=false i puste profile; nie zakładaj ich trwałości po restarcie.

Możesz zmienić folder w **Ustawienia Projektu i Trenera AI → Lokalny folder
zadania → Otwórz wskazany folder**. Podaj pełną ścieżkę Windows istniejącego
folderu. Otwieranie nowego zadania wymaga rozstrzygnięcia lokalnych draftów;
zgoda AI i profile nie są dziedziczone. Ścieżki plików w zadaniu są względne
POSIX, np. `src/main.ts`, bez `..`, ADS i junction/symlink. Limit1000 widocznych
plików/1MiB UTF-8 na plik; katalogi zależności i `.paircoach` są pomijane.

## 4. URL, token, LIVE i kontrola działania

**LIVE jest domyślne.** Na `http://127.0.0.1:8080/` klient sam pobiera token
z `/dev/bootstrap`; każde `/api/*` wymaga Bearer, WS zaczyna się od HELLO.
Nie otwieraj bootstrapu, żeby kopiować odpowiedź do raportu. Nie wklejaj tokenu
w czat/log/screenshot ani query string. Obsługiwany format launchera to
`http://127.0.0.1:8080/#token=...`; klient usuwa hash. Obecne `npm start`
nie wypisuje tokenu ani nie jest takim launcherem.

**Nie ustawiaj tu `NODE_ENV=production`**: wyłącza bootstrap, a obecny standardowy
CLI nie dostarcza alternatywnego tokenu do przeglądarki. Nie ma obsługi dowolnego
`PAIRCOACH_TOKEN` przez ten CLI. Tryb zamkniętego bootstrapu wymaga osobnego,
odebranego launchera/autoryzowanego sposobu przekazania tokenu — poza tą dostawą.
Nie wyłączaj Host/Origin, auth ani loopback, aby obchodzić brak połączenia.
Nie wystawiaj portu w LAN/Cloud Run; `APP_URL` z historycznego AI Studio nie
konfiguruje tego lokalnego uruchomienia. Nie trzeba `.env`; backend czyta
zmienne bieżącego procesu. Nie ustawiaj klucza Gemini jako `VITE_*`.

Kontrola ręczna (do wykonania na finalnym SHA, tutaj NOT_RUN):
1. Otwórz LIVE. Zadanie `challenge.md` ma się pojawić, stan połączenia nie może
   pozostać szary/offline; sam komunikat startu nie dowodzi zdrowego produktu.
2. Utwórz np. `solution.js`, wpisz tekst, poczekaj na potwierdzony autosave/ACK,
   odczytaj rzeczywisty plik w `$workspace`. Nie uznaj samego widoku za zapis.
3. Żądanie `http://127.0.0.1:8080/api/session` otwarte bez Bearer powinno zwrócić
   401; nie jest to awaria serwera. W tej bazie nie ma osobnego `/health`.
4. Przy błędzie połączenia zachowaj draft i komunikat, sprawdź proces/port,
   folder/uprawnienia i świeży token. Nie uznawaj strony MOCK za naprawę LIVE.

Jawny symulator: `http://127.0.0.1:8080/?mock=1`. Zmienia stan lokalnie, nie
potwierdza zapisu backendu, uruchomienia Gemini, STOP ani recovery. Przełącznik
transportu jest w DevSimulatorBar; usunięcie `?mock=1` wraca do LIVE.

## 5. Zgoda i Gemini (opcjonalny klucz ustawiany lokalnie)

Bez klucza Gemini edytor LIVE pozostaje dostępny. Provider
`LOCAL_FALLBACK_NO_GEMINI_KEY` jest celowo **SILENT**, nie analizuje kodu i nie
udaje działającego AI. Brak klucza/zgody nie jest testem realnego Gemini.
W ustawieniach `aiConsent=false` blokuje wysyłkę kontekstu. Włączenie zgody
pozwala wysyłać do zewnętrznego dostawcy dozwolony kontekst zadania. Usuń
wrażliwe dane ze źródeł; filtr nazw nie wykrywa każdego sekretu w zwykłym pliku.

Aby użyć własnego klucza, zatrzymaj serwer zgodnie z sekcją7, w **lokalnym**
PowerShell ustaw zmienną bez wpisywania sekretu w historii poleceń:

```powershell
$secret = Read-Host 'Lokalny klucz Gemini (nie wysyłaj go nikomu)' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try { $env:GEMINI_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr); Remove-Variable secret, ptr }
try { npm.cmd start }
finally { Remove-Item Env:GEMINI_API_KEY -ErrorAction SilentlyContinue }
```

Klucz w czasie pracy jest dostępny procesowi backendu w pamięci/środowisku,
nie jest sejfem systemowym. Nie zapisuj go w `.env`/repo/paczce, nie uruchamiaj
`Get-ChildItem Env:` do raportu. `GEMINI_MODEL` opcjonalnie zmienia model;
obecny domyślny w kodzie to `gemini-2.5-flash`, nie gwarancja dostępności konta.
Po starcie: otwórz LIVE, **Ustawienia → Zgoda na asystę Trenera AI → Zapisz
Ustawienia**, rozpocznij timer/próbę, następnie napisz do trenera na czacie.
Sprawdź rzeczywistą odpowiedź/status (READY/THINKING/FAILED); odmowa dostawcy
lub SILENT nie dowodzi poprawnego pokazu. Ewentualny błąd zgłoś bez payloadu
z kluczem i bez kopiowania sekretów. Realny Gemini w tej dostawie NOT_RUN.

## 6. Run/Test, weto i ograniczenia

### Docelowy przebieg po finalnej integracji — tutaj NOT_RUN

Bez DevTools, własnego runnera, kopiowania tokenu czy edytowania package.json:

1. Otwórz **Ustawienia Projektu i Trenera AI → Konfiguracja Run/Test i kontekstu AI**.
   W **Profile uruchamiania (JSON, [] = brak)** wpisz jawne executable/args/cwd.
   **Zapisz Ustawienia** jest zatwierdzeniem polecenia dla tego folderu.
   Poczekaj na potwierdzenie serwera; błędny formularz pozostaje otwarty.
   Nowy folder nie dziedziczy uprawnień do uruchamiania. `[]` oznacza brak profili.
2. Dla prostego `solution.js` w nowym workspace użyj poniższego profilu
   (sprawdź ścieżkę przez `(Get-Command node.exe).Source`; JSON wymaga `\\`
   lub `/` w ścieżce). W pliku wpisz `console.log('PairCoach ZIP smoke');`.

   ```json
   [{"kind":"RUN_MAIN","executable":"C:/Program Files/nodejs/node.exe","args":["solution.js"],"cwd":".","timeoutMs":10000,"testReportFormat":"NONE","testReportGlob":null}]
   ```

3. Po autosave/ACK naciśnij **Run Main**. W konsoli sprawdź tekst, zakończenie
   i kod wyjścia. Dla `RUN_MAIN` wynik testów to **NOT_APPLICABLE**; dla `RUN_TESTS`
   z `testReportFormat: "NONE"` lub przy braku świeżego raportu — **UNKNOWN**, nie PASSED.
   Polecenie wykonuje się w folderze zadania, nie w instalacji aplikacji.
4. Aby sprawdzić **Stop**, zmień własny plik na
   `setInterval(() => console.log('running'), 1000);`, poczekaj na zapis,
   uruchom ponownie, naciśnij **Stop** i potwierdź koniec własnego procesu.
   Zwykły smoke nie zastępuje oddzielnych dowodów process-tree/timeout/crash.
5. **Run Tests** wymaga osobno zatwierdzonego `RUN_TESTS`. Struktura jest taka
   sama; dla rzeczywistych testów JUnit ustaw `testReportFormat: "JUNIT_XML"`
   i `testReportGlob` na świeży raport generowany przez Twój program testów.
   Nie kopiuj starego XML ani nie uznawaj exit0 za zaliczenie testów.
6. **Ustawienia → Kopie odzyskiwania (Snapshots)** pokazuje kopie wykonane
   przez cykl życia sesji. Po utworzeniu kopii w finalnym produkcie zmień plik
   i zachowaj autosave/ACK. Wybierz **Przywróć** przy konkretnej kopii,
   następnie przeczytaj i jawnie zaakceptuj propozycję przywrócenia. Sprawdź
   plik na dysku i backup stanu sprzed restore. Nie kopiuj snapshotów ręcznie.
   Dokładny moment capture i lokalizacje materiałów finalnego G3 wymagają
   potwierdzenia na finalnym SHA; pustej listy nie uznawaj za test restore.
7. **🏁 Zakończ** → wybierz powód → potwierdź. Raport w dolnym panelu może
   przejść przez PENDING. Dopiero **READY** z treścią potwierdza generowanie;
   przy FAILED użyj **Ponów generowanie raportu**, zachowując materiał próby.
   Bez realnego Gemini jawnie odnotuj fallback/brak klucza, nie PASS AI.
   Trwałe fakty i raport lokalny mają pozostać dostępne zgodnie z finalną wersją.

Profile to zaufany kod lokalny z uprawnieniami Twojego konta, **nie sandbox**.
`cwd` musi być wewnątrz workspace; timeout1000..300000ms. `npm.cmd`, `.bat`,
`.cmd`, potoki i `&&` nie są zwykłym EXE przy shell:false. Używaj jawnego
`node.exe`/`python.exe`/`java.exe` i oddzielnej tablicy args, bez powłoki.
Aplikacja nie instaluje tych toolchainów. Brak profilu/toolchaina nie uprawnia
trenera do wyboru lub instalacji programu.

- Exit0 bez świeżego raportu testów to UNKNOWN, raport0testów to NO_TESTS,
  a nie PASSED. Wynik Run sprzed edycji nie sprawdza aktualnej wersji zadania.
- **Stop uruchomienia** dotyczy własnego drzewa procesu, nie weta trenera ani
  zatrzymania całego serwera. Timeout ma ten sam zakres. Windows taskkill/T/F
  wymaga odrębnego dowodu na zintegrowanym finalnym produkcie.
- **2×Esc** lub przycisk awaryjny wetuje trenera, nie cofa zapisanych kroków;
  Undo/Redo to osobna czynność. Po wecie nowy tekst człowieka i spóźniony krok
  mogą dać jawny konflikt. Zachowaj obie wersje; wybierz świadomie zachowanie
  lokalnej lub załadowanie dyskowej i poczekaj na prawdziwy zapis/ACK.
- CODE_REVIEW: notatki w `review.md`, bez samodzielnej naprawy źródeł przez AI;
  docs/autocomplete pozostają NOT_INSTALLED.

## 7. Zatrzymanie, dane recovery i bezpieczny powrót

Przed zamknięciem: poczekaj na autosave/ACK; zachowaj osobno niezapisany draft.
Jeśli jest aktywny Run, najpierw Stop i potwierdzenie
końca własnego drzewa, potem zamknięcie sesji/raport według odebranej wersji.
W oknie `npm start` naciśnij Ctrl+C; jeśli Windows zapyta o zakończenie zadania
wsadowego, potwierdź świadomie. Sprawdź w Menedżerze zadań/Resource Monitor,
że **Twój** serwer skończył i listener8080 zniknął; nie zabijaj wszystkich node.exe.
Sam Ctrl+C nie jest dowodem integralności danych ani process-tree testu.

Przed zmianą wersji zachowaj poprzednią instalację/ZIP+manifest oraz kopię
workspace i całego `$data` po zatrzymaniu aplikacji. Nie aktualizuj w miejscu.
Nową wersję sprawdzaj w nowym katalogu i na kopii danych, nie podmieniaj danych
wstecznie bez potwierdzonej zgodności. Rollback: zatrzymaj własny nowy proces,
zachowaj także jego dane/drafty, wróć do starej instalacji **z odpowiadającą jej
kopią danych**. Nie nadpisuj nowszej pracy starszą kopią bez jawnej decyzji.
Brak migratora i gwarancji zgodności formatów recovery w tej bazie.

Co zabezpieczyć przy przerwaniu/awarii:
- workspace, w tym ukrytą `.paircoach/rename-recovery` (ochrona przerwanego
  rename na woluminie zadania) i ewentualne pliki `.paircoach-write-*`;
- cały `PAIRCOACH_DATA_DIR`, szczególnie podkatalog danej ścieżki workspace;
  minimalne kopie usunięć są w `trash/`; dokładne lokalizacje journal/snapshot finalnego G3 należy potwierdzić po
  integracji. RECOVERY_REQUIRED wymaga zachowania dowodów, nie kasowania dziennika;
- draft przeglądarki: `localStorage` klucz
  `paircoach:draft:v3:<baseUrl>:<rootPath>`. Nie czyść danych witryny i nie zmieniaj
  profilu przeglądarki/origin, zanim skopiujesz tekst. To nie backup dyskowy.

Nie kasuj plików recovery, aliasów/hardlinków ani dzienników „dla naprawy”.
Nie przywracaj snapshotu ręcznym kopiowaniem nad aktywnym workspace. W razie
błędu zachowaj obie wersje/dane i zgłoś K exactSHA z manifestu, wersje narzędzi,
komendę, kod/status błędu i ścieżki (bez tokenu, klucza i prywatnej treści).
Odebrane modułowo29testów Runner/Report Windows nie dowodzi journal recovery
całego produktu i nie wymaga ponownego wykonywania w tej dostawie.
