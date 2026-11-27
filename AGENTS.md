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

W IntelliJ IDEA 2025.2.6 uruchomienie JUnit z zielonego trójkąta może
zatrzymać się jeszcze przed testem, mimo poprawnego importu Mavena i JUnit.
Jeżeli `idea.log` pokazuje `EelBuildCommandLineBuilder` i komunikat poniżej,
krok **Build/Make** przed uruchomieniem próbuje przełożyć ścieżkę projektu
WSL na ścieżkę środowiska kompilacji IntelliJ (EEL/JPS). Konwersja kończy
się błędem i runner JUnit nie startuje.

```text
Failure of obtaining prefix: could not convert LocalEelDescriptor to EelPath.
The path does not belong to the default NIO FileSystem
```

### Ustawienie dla każdego projektu Maven w WSL

1. Otwórz ćwiczenie z jego `pom.xml` jako projekt Maven. W **File → Project
   Structure → Project** wybierz SDK z tej samej dystrybucji WSL.
   W **Settings → Build, Execution, Deployment → Build Tools → Maven →
   Importing** ustaw **JDK for importer → Use Project JDK**. Gdy import
   nie widzi JUnit, użyj **Reload All Maven Projects** w oknie Maven.
2. W **Settings → Build, Execution, Deployment → Build Tools → Maven →
   Runner** odznacz **Delegate IDE build/run actions to Maven**, jeśli
   jest zaznaczone. W poprzednim ćwiczeniu ta opcja zamieniała krok
   **Build/Make** przy uruchamianiu `main` w Maven `install`, który
   uruchamiał również testy.
3. Otwórz **Run → Edit Configurations → Edit configuration templates… →
   JUnit**. W **Before launch** usuń krok **Build** lub **Make**.
   Dodaj **+ → Run Maven Goal**, wskaż `pom.xml` tego ćwiczenia i wpisz
   `test-compile` w polu polecenia. Ten etap kompiluje źródła i testy.
   Po kompilacji wybraną klasę lub metodę uruchamia runner JUnit w IntelliJ.
4. Powtórz krok 3 w istniejących konfiguracjach JUnit tego projektu.
   Szablon jest zapisywany per projekt i działa dla nowych konfiguracji
   tworzonych z zielonego trójkąta. Wcześniej zapisane konfiguracje
   zachowują własne kroki. Dla konfiguracji **Application** użyj
   `compile` w **Before launch**, jeśli potrzebujesz uruchomić samo `main`.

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
