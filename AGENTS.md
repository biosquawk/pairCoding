# Instrukcja pracy w PairCoach

Przed zmianą przeczytaj właściwą zasadę i nadrzędną korektę governance
w [ARCHITECTURE.md](ARCHITECTURE.md), dotknięty kontrakt, kod i testy.
Nie powielaj manifestu w kartach.

- Właściciel określa cel. ROOT/operator jest kustoszem kontraktu i prowadzi
  niezależny odbiór; tylko ROOT zmienia normy za wyraźną zgodą Właściciela.
  Szeroka fraza maintainer w §8 nie uprawnia K/P5/P6 do osłabiania norm
  lub aktywnych kontroli dla zielonego wyniku. Eskalacja: ROOT → Właściciel.
- K operacyjnie egzekwuje wizję, ustala ownership, integruje i wydaje scoped
  ACCEPT/REJECT: zakres/SHA, punkt manifestu lub AC-ELA, rzeczywisty dowód
  z rewizją i środowiskiem, konkretny brak/naruszenie i następny krok.
  Oddziel brak dowodu, blokadę środowiska i potwierdzoną wadę.
  NOT_RUN, FAIL i PASS są różne; przyjęcie dostawy nie odbiera całego produktu.
- Oficjalny transport: REVIEW_DECISION ACCEPTED albo CHANGES_REQUESTED
  na właściwym work_id/execution_id, bez nowego enum REJECT.
  Wynik dopisz do istniejącej macierzy odbioru, nie do nowych kampanii.
- P1 backend/API, P2 frontend/UX, P3 QA/E2E, P4 build/wdrożenia:
  rozłączne zakresy, jedna integracja. P5 chroni WriteGate/workspace/limity
  i mechanizm testów, nie żąda przebudowy architektury.
- P6 podczas implementacji pozostaje bez zadania/paused; dopiero gotowy
  kandydat przed wydaniem: RO AC-103, koszt I/O i wydajność.
  Nie zarządza wizją, agentami lub kompozycją i nie jest bramką integracji.
- JUDGE tylko incydenty zasobów/uprawnień lub identyczne nieudane próby
  bez nowego dowodu; nie automatyczny stoplicznik kolejnych napraw.
- Zachowaj aktywne asercje oraz odniesienia do jawnie wycofanego LSP;
  historyczny FAIL nie staje się PASS. Nie deklaruj fikcyjnego CI.
  Nie przebudowuj Thalamusa ani procesu. Dokumentacja nie blokuje Java21 GUI.


## IntelliJ IDEA na Windows z projektem Maven w WSL

**Stanowisko sprawdzone 14.12.2026** — IntelliJ IDEA **2025.2.6** (IU-252.28539.13),
Ubuntu/WSL, Maven 3.8.7, SDK projektu `openjdk-27 (WSL)`. Przed podaniem ścieżki
menu porównaj wersję z `-Didea.version` w poleceniu lub z bieżącym `idea.log`.
Sprawdź [menu w dokumentacji IDEA 2025.2](https://www.jetbrains.com/help/idea/2025.2/work-with-maven-goals.html)
albo na ekranie użytkownika. Jeśli wersja się zmieniła, sprawdź jej dokumentację.
Gdy nie potwierdzisz nazwy kontrolki, powiedz to wprost. Nie zgaduj.

### Pierwsze sprawdzenia agenta

1. Zacznij od ostatniego `Caused by` lub linii asercji oraz całej komendy z konsoli.
   Ustal, czy błąd wystąpił w Build/Make, Mavenie, wykrywaniu testów czy w samym teście.
   Podaj od razu jeden krok właściwy dla tego etapu. Gdy użytkownik prosi o instrukcję,
   ogranicz diagnozę do odczytu.
2. Ustal faktycznie otwartą lekcję. W działającym PairCoach sprawdź `durableProject.exercisePath`
   w `GET /api/durable-project` na porcie użytkownika. Ostatni zapis znajdziesz w polu
   `exercisePath` w `.pairCoding/codex/state.json` projektu. Pracuj w folderze z
   `pom.xml` oraz `src/`. Szablony w `.pairCoding/learning-pack` i kopia kontenera
   `/workspace` nie odzwierciedlają konfiguracji IntelliJ.
3. W folderze lekcji sprawdź zapisane ustawienia i wyniki kompilacji.

```bash
rg -n 'RunManager|configuration name=|<module name=|customMavenHome|Make|Maven.BeforeRunTask' .idea/workspace.xml
rg -n 'project-jdk-name|pom.xml' .idea/misc.xml
command -v mvn && readlink -f "$(command -v mvn)" && mvn -v
find target/test-classes target/classes -name '*.class' -print
```

Porównaj konfigurację wybraną w `RunManager` z nazwą klasy i metody w komendzie.
Jeśli widzisz w konsoli `JUnitStarter`, ustal, czy JUnit znalazł klasę i wykonał test.
`ExerciseTest` oraz `ExerciseTest.observesDifferentFinishedThread` mają osobne
sekcje `<method>`. Sprawdź również czas zakończenia `updateAllMavenProjects`
w `%LOCALAPPDATA%\JetBrains\IntelliJIdea2025.2\log\idea.log`. Przy zewnętrznym
zapisie modelu ścieżki `output` i `output-test` są w
`projects/<projekt>.<identyfikator>/external_build_system/modules/<moduł>.xml`
pod tym samym katalogiem IDEA.

### Wybór naprawy po objawie

- **`Failure of obtaining prefix` / `LocalEelDescriptor to EelPath`**. Sprawdź
  `EelBuildCommandLineBuilder` w logu i `Make` w aktywnej konfiguracji.
  W **Run → Edit Configurations… → JUnit** wybierz tę klasę lub metodę.
  Usuń **Build/Make** i ewentualne Maven `install` z **Before launch**.
  Wybierz **Modify options → Before Launch → Add before launch task → Run Maven Goal**.
  Wskaż `$PROJECT_DIR$/pom.xml`. Wpisz `test-compile` dla JUnit lub `compile`
  dla Application z `main`. Szablon **Edit configuration templates… → JUnit**
  obejmuje tylko nowe konfiguracje w tym projekcie.
- **`cannot open /tmp/…/bin/mvn: No such file`**. W **File → Settings → Build, Execution, Deployment → Build Tools → Maven**
  ustaw **Maven home path** na `\\wsl.localhost\Ubuntu\usr\share\maven`. Windows przyjął tę
  ścieżkę UNC. Wartość `/usr/share/maven` działa w terminalu Ubuntu, ale nie zadziałała
  w tym polu. Sprawdź `customMavenHome` w `.idea/workspace.xml`. Sam poprawny
  `MavenRuntime` w `.idea/remote-targets.xml` nie wystarczył. W **Importing** sprawdź
  **JDK for importer → Use Project JDK**, w **Runner** odznacz **Delegate IDE build/run actions to Maven**.
  Wykonaj **Reload All Maven Projects** i poczekaj na zakończenie importu.
- **`ClassNotFoundException: course.ExerciseTest`**. Sprawdź, czy kompilacja utworzyła
  klasy testu i programu. Jeśli istnieją, porównaj `-classpath` z `target/test-classes`
  i `target/classes`. Gdy obu brak w komendzie, zacznij od ponowienia po zakończeniu
  importu. W razie potrzeby sprawdź **Use classpath of module** i ścieżki wyjściowe modułu.
  W lekcji `01-observe-worker-thread` (moduł `concurrency-kata`) pierwsza próba
  zbiegła się z importem. Kolejna zawierała obie ścieżki i uruchomiła test.
- **`AssertionFailedError: WORKER_IDENTITY` w `ExerciseTest.java:11`**. JUnit
  dotarł do oczekiwanej asercji w starterze lekcji 1/100. Zakończ diagnostykę IDE.
  Rozróżnij udane uruchomienie testu i niezaliczone ćwiczenie.

[Krótka instrukcja dla użytkownika i polecenie sprawdzające w Ubuntu](README.md#junit-w-intellij-na-wsl).

### Co zmieniono w ćwiczeniu `01-process-array`

W lokalnym `.idea/workspace.xml` ustawiono krok
`Maven.BeforeRunTask` z `file="$PROJECT_DIR$/pom.xml"` i
`goal="test-compile"` w szablonie JUnit oraz w istniejącej konfiguracji
testu. Po tej zmianie nowa konfiguracja dla całej klasy także przejęła
ten krok z szablonu. IntelliJ wykonało oba testy. `pusteWejscie()`
przeszedł, a przykład zgłosił oczekiwaną różnicę `[-1, -3]` wobec `[]`
w kodzie startowym. Ustawienia JDK i Maven
`release` mogą mieć różne wartości, np. JDK 27 w WSL i `release 11`
w ćwiczeniu.

W logu z PairCoach ścieżka `/workspace` wskazuje na kontener, w którym
Maven działa niezależnie. Jeśli Surefire wykazuje wykonane testy, a
przy komunikacie Jansi o `/tmp` z `noexec` pojawia się
`AssertionFailedError`, test dotarł do asercji. Przy błędzie EEL/JPS
szukaj przyczyny w logu IntelliJ. Osobne przypadki z cache Mavena,
importem projektu i konfiguracją `main` są opisane w
[instrukcji IntelliJ i Maven w WSL](docs/development-20261113.md#10-intellij--maven-w-wsl--sprawdzona-naprawa-14112026).
