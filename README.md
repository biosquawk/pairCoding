# PairCoach

> Bieżąca linia rozwojowa zawiera kompaktowy GUI, domyślną Darculę i dwa motywy Solarized, przełącznik PL/EN, trwałe projekty treningowe oraz trenera z adapterami Codex CLI, Claude CLI i URL API i wykonanie zadań w Dockerze. [Aktualny zakres i wyniki kontroli](docs/development-20261113.md) rozdzielają sprawdzone funkcje od niezaliczonej pełnej bramki i odbioru całego Zadania 9.

Lokalny trener programowania: edytor Monaco, czat z AI, uruchamianie programu i testów, snapshoty oraz raport końcowy. Interfejs i backend znajdują się w tym repozytorium.

**Java w WSL** · [Jak uruchomić test w IntelliJ i rozpoznać błędy JUnit](#junit-w-intellij-na-wsl)

## Połączenia i modele trenera

W górnym pasku wybierz **Połączenie z modelem** i jeden z adapterów **Codex CLI**, **Claude CLI** lub **URL API**. Menu **Model trenera** pokazuje dostępne profile. Każdy profil ma nazwę i krótki opis w jednym klikalnym wierszu. Domyślne połączenie nadal używa Codex CLI z profilem **GPT-6.1 Terra medium**.

Konfiguracja obejmuje Terra i Sol w trybach medium/high, Sonnet 5.6 w trybach low/medium/high oraz Haiku 5.5 w trybach medium/high. Opisy i parametry zmienisz w [paircoach.config.json](paircoach.config.json). Zobacz [instrukcję konfiguracji](docs/coach-observability.md#wybór-połączenia-w-ide), [pełne wyniki benchmarku modeli](docs/coach-model-benchmark-3.0.1.md) i [historię wydań](CHANGELOG.md).

## Charakter nauczyciela: AGENTS.md i skille

Edytuj [characters/default/AGENTS.md](characters/default/AGENTS.md) oraz [characters/default/skills](characters/default/skills/). To globalny profil nauczyciela, wspólny dla Javy, Pythona i innych zadań. W [paircoach.config.json](paircoach.config.json) ustaw `"character": "default"` albo `"character": "halloween-theme"`; w tym samym pliku wybierasz model i poziom rozumowania. Przy starcie trenera wybrany pakiet jest kopiowany do prywatnej instancji Codexa jako `AGENTS.md` i `.agents/skills`. Edytuj przed uruchomieniem; po zmianie zrestartuj aplikację, bez przebudowy.

[Instrukcja edycji, struktura i dodawanie własnych charakterów](characters/README.md). Repozytoryjny [AGENTS.md](AGENTS.md) jest instrukcją dla programistów aplikacji, nie dla nauczyciela.

## Uruchomienie

Wymagany Node.js **22.22.0 lub nowszy** i npm. Z katalogu sklonowanego repozytorium:

```sh
npm ci
npm run build
npm start
```

Otwórz **http://127.0.0.1:8080/**. `npm start` uruchamia backend REST/WebSocket z obsługą zbudowanego interfejsu. `npm run preview` uruchamia wyłącznie podgląd frontendu. Pozostaw terminal serwera otwarty.

Backend nasłuchuje lokalnie. Standardowy start developerski korzysta z lokalnego bootstrapu tokenu; nie ustawiaj `NODE_ENV=production` bez skonfigurowania sposobu przekazania tokenu klientowi.

### Katalog roboczy sesji Codex

Katalogiem roboczym wznowionej sesji Codex jest folder wydania Thalamus Builder
(sprawdzono 14.12.2026). W Ubuntu przejdziesz do niego poniższym poleceniem.

```bash
cd ~/dev/thalamus_builder/releases/e801f9eb667296c96a3e3a168c5deaf829a7c654-0ccbbf8dd1bd47bf87bbe00fce2d747e
```

Kod i historia Git PairCoach na tym stanowisku znajdują się w osobnym katalogu.
Przed pracą nad aplikacją przejdź do niego i sprawdź bieżącą gałąź.

```bash
cd ~/dev/thalamus_builder_data/projects/paircoach/Desks/SharedDesk/projectSpace/pairCoding
git status --short --branch
```

Po zmianie wydania sprawdź katalog sesji poleceniem `pwd -P`.

### Start bez argumentów w Ubuntu/WSL — bieżące stanowisko

Skrypt [start.sh](start.sh) uruchamia backend i zbudowany interfejs z obecnym
przygotowanym środowiskiem **Java 21**, trenerem Codex i portem **18120**:

```bash
cd /home/darulec/dev/codex_prjects/pairCoding-publication-20261112
./start.sh
```

Otwórz **http://127.0.0.1:18120/**. Pozostaw terminal otwarty; **Ctrl+C** zatrzymuje
serwer. Skrypt można też wywołać pełną ścieżką z innego katalogu.
W Windows plik znajduje się pod
`\\wsl.localhost\Ubuntu\home\darulec\dev\codex_prjects\pairCoding-publication-20261112\start.sh`;
uruchamiaj go w terminalu Ubuntu/WSL.

Po restarcie kliknij **oddityHome** na liście **Ostatnio otwierane projekty**.
Jeżeli lista jest jeszcze pusta, kliknij **Otwórz projekt** i wybierz istniejący plik
`\\wsl.localhost\Ubuntu\home\darulec\dev\codex_prjects\pairCoding-publication-20261112\java-puzzlers\01-oddity\oddityHome.paircoding.json`.
Przywróci to zapisany projekt i ćwiczenie. Kolejne zagadki wybierasz przez
**Otwórz folder…** w katalogu `java-puzzlers`. Skrypt nie resetuje rozwiązań,
nie tworzy nowego projektu i nie uruchamia programu ani testów ucznia.

Wymagane są istniejące zależności aplikacji i build (`npm ci`, `npm run build`),
Node >=22.22.0 oraz dostępny i zalogowany Codex CLI. Jeżeli Node w PATH jest zbyt
stary, skrypt próbuje wybrać już zainstalowany Node 22 przez NVM. Narzędzi nie
instaluje. Model i charakter nadal wybierasz w `paircoach.config.json`.
Docker musi działać do Run/Test; jego niedostępność nie odbiera możliwości edycji.

Domyślne ścieżki odnoszą się do **tego przygotowanego stanowiska**, nie do świeżego
klonu repozytorium:

- konfiguracja: `../paircoach-live-20261113/zadania-java.runtime.json`;
- przygotowany runtime: `../paircoach-stabilization-evidence-20261113/java21-prepared/jobs/java-maven-21`.

Są rozwiązywane względem katalogu skryptu. Po przeniesieniu aplikacji można je
nadpisać zmiennymi `PAIRCOACH_RUNTIME_CONFIG` i `PAIRCOACH_PREPARED_RUNTIME`
(dla drugiej podaj katalog zawierający `receipt.json`). Port zmienia
`PAIRCOACH_HTTP_PORT`, a program Codexa — `PAIRCOACH_CODEX_EXE`.
Skrypt korzysta z istniejącego przygotowania i walidacji serwera; nie pobiera
obrazów, nie tworzy potwierdzeń przygotowania i nie przełącza wykonania na hosta.
Na nowym stanowisku najpierw przygotuj runtime publicznym `npm run runtime:prepare`
według [instrukcji](docs/windows-polyglot.md), a następnie wskaż jego konfigurację
i katalog wyniku. Zajęty port powoduje błąd; skrypt nie zabija innej instancji.

## Projekt treningowy, wygląd i język

Po starcie aplikacja jest **pusta**, także przy skonfigurowanym workspace.
Najpierw wybierz **Utwórz projekt** (nazwa i istniejący folder dostępny dla backendu)
albo **Otwórz projekt** i wskaż zapisany `NAZWA.paircoding.json`.
Dopiero w otwartym projekcie użyj **Otwórz folder…**, aby wybrać ćwiczenie.
Jeden projekt treningowy może obejmować kolejne foldery ćwiczeń; nie kopiuje ich źródeł.

Stan projektu zapisuje się automatycznie: ostatnie ćwiczenie, zakładki/widok,
historia czatu i kontekst trenera. Zapis kodu nadal wymaga ACK.
Przed **Zamknij projekt** poczekaj na potwierdzenie zapisu; aplikacja wraca do pustego widoku.
Po zamknięciu strony lub restarcie serwera wybierz ponownie **Otwórz projekt**
i ten sam plik, aby wrócić do zapisanej pracy (timer jest przywracany jako wstrzymany).
W panelu **Pliki projektu** lista **Ostatnio otwierane projekty** pozwala wrócić
jednym kliknięciem do jednego z 10 ostatnich projektów. Pokazuje nazwę i pełną
ścieżkę pliku; zapisuje się lokalnie w tej przeglądarce dla danego adresu aplikacji
i pozostaje po restarcie. Projekt trafia na listę dopiero po poprawnym otwarciu
lub utworzeniu — wcześniejsze projekty trzeba otworzyć jeden raz. **×** usuwa
wyłącznie skrót z listy, bez usuwania projektu ani rozwiązań. Nieudane otwarcie
zachowuje bieżący projekt i pokazuje błąd; przeniesiony plik można wskazać ponownie
przez **Otwórz projekt**. Czyszczenie danych przeglądarki usuwa tę listę.
W oknie wyboru projektu lub ćwiczenia pole **Bieżący folder** można kliknąć,
edytować i wkleić do niego pełną ścieżkę katalogu dostępną dla backendu
(w Ubuntu/WSL — ścieżkę Linux). **Enter** lub **Przejdź** odczytuje folder.
Następnie kliknij plik `.paircoding.json` albo **Otwórz ten folder** dla ćwiczenia.
Samo wpisanie ścieżki nie przełącza projektu; błędna ścieżka i anulowanie
pozostawiają bieżący projekt. Nie skanuje się całego dysku.
Zachowaj cały folder projektu, w tym `.pairCoding/codex/`; po rzeczywistym wywołaniu
Codexa plik `.pairCoding/codex/resume.json` zawiera ID i argumenty wznowienia
z terminala, wymagające tego samego konta/CODEX_HOME. Nie kopiuj danych logowania.

Ustal z trenerem na czacie, co chcesz przećwiczyć. Zacznij np. od „Chcę
przećwiczyć analizę złożoności” albo „Naucz mnie rekurencji”. W trakcie
pracy nad ćwiczeniem PairCoach zachowuje ostatni tak podany cel w krótkiej
historii przekazywanej przy zmianie wątku. Możesz go zastąpić nowym.
Po ponownym otwarciu ćwiczenia aplikacja odtwarza kontekst rozmowy
z ostatnich 20 wiadomości. Aby zmienić treść ćwiczenia, napisz
„Rozszerz bieżące zadanie zgodnie z ustaleniem” lub użyj
`/zadanie Dodaj kolejne ćwiczenie o złożoności` (ang. `/task`).
W trybie implementacji trener może w tej jednej turze zmienić skonfigurowany
plik Markdown z treścią zadania, nawet gdy masz otwarty kod. Plik musi być
zapisywalny i objęty kontekstem ćwiczenia. Po zapisie sprawdź zakładkę
**Zadanie**. Weto i historia zmian działają tak samo jak przy edycji kodu.
Jeśli najpierw chcesz omówić pomysł, dopisz do prośby „tylko na czacie”
lub „bez zapisu”. Działa to również po użyciu skrótu **Zmień zadanie**.
Następnie możesz poprosić o zapis w osobnej wiadomości.

Na pasku obok zegara **Tokeny sesji** obejmują historię wznowionej sesji.
Wiersz **Od otwarcia** pokazuje przyrost od pierwszego odczytu po otwarciu
ćwiczenia w tej karcie. Odświeżenie strony zaczyna nowy pomiar przyrostu.
Ponowne połączenie bez odświeżania zachowuje punkt początkowy. Kliknij licznik,
aby zobaczyć liczbę nowych wywołań, przyrost szacowanych kredytów
i osobne sumy sesji oraz projektu. Jeżeli przy odświeżaniu trwała już
odpowiedź, jej pomiar może zwiększyć sumę bez nowego wywołania.
Kredyty są szacunkiem aplikacji opartym na zapisanych stawkach modelu.

Trener sieciowy uruchamia się po pytaniu na czacie lub po zapisaniu prośby
w komentarzu w edytorze PairCoach. Działa też bezpośrednie pytanie,
np. `//co robi thread???`. Aby jednoznacznie zwrócić się do trenera, wpisz
`// AI: Wyjaśnij różnicę między run() i start()`. Gdy zaczynasz komentarz od `AI:` i jeszcze piszesz,
trener czeka 3,5 s od ostatniej zmiany prośby bez końcowej interpunkcji.
Samą literę lub początek pytania po `AI:`, np. `j`, `jak` albo `czy możesz`,
możesz zostawić na dłużej. Trener poczeka na dalszy ciąg. Krótkie prośby
takie jak `AI: pomóż` działają bez interpunkcji.
Znak zapytania skraca ten czas do 1,2 s. Usunięcie pytania przed wysłaniem
anuluje oczekiwanie. Automatyczny zapis odzyskanego draftu po odświeżeniu
lub ponownym połączeniu nie wysyła prośby do trenera. Wpisanie etykiety
takiej jak `"How does this work?"` lub `"Delete class"` nie uruchamia trenera.
W starszych ćwiczeniach można nadal ręcznie wpisać w tekście bezpośrednią
prośbę o pomoc, np. `"Proszę o wskazówkę"`. Zmianę kodu zleć w komentarzu
lub na czacie. Wklejone literały tekstowe pozostają danymi. Gdy wklejasz
kod razem z pytaniem, nawet w jednym wierszu, oznacz prośbę komentarzem
`// AI: ...` lub `# AI: ...`. Samo pytanie wklejone do komentarza
przy istniejącym kodzie działa też bez tego oznaczenia. Zwykła edycja, Run/Test
i zegar działają lokalnie. IDE wysyła ograniczony kontekst projektu. Przy
wznowieniu Codex wykorzystuje historię wątku, a PairCoach przekazuje zmiany
kontekstu. Zmiana modelu lub 10 minut od ostatniego zmierzonego wywołania
oznaczają nowy wątek przy następnej prośbie. Jeżeli przy wznowieniu cache
był pusty albo świeże wejście przekroczyło całe wejście poprzedniej tury,
trener przez cztery kolejne prośby zaczyna od krótkiego kontekstu ćwiczenia.
Zapisany identyfikator z końcówką zakresu `:latest` służy
do ręcznego wznowienia ostatniej zakończonej tury w terminalu.

Licznik obok zegara pokazuje świeże tokeny wejściowe razem z wyjściowymi oraz
osobno wejście z cache. Po kliknięciu widać pomiar sesji, historię projektu
i ostatnie wywołania trenera oraz raportów AI. Znak ≥ oznacza dolną granicę,
gdy trwa wywołanie lub brakuje części danych. Szczegóły pokazują również
wywołania bez pomiaru i błąd zapisu rejestru. Dostępność modelu i limity
konta zależą od dostawcy.

Przycisk motywu przełącza **Darcula** (domyślna dla nowego wyboru),
**Solarized Dark** i **Solarized Light**. Obok niego przycisk z ikoną wampira
włącza **Vampire**: grafitowe powierzchnie i czerwone odcienie tekstu, obramowań
oraz składni edytora. Jego stan włączony jest dostępny także dla czytnika ekranu;
oba przyciski obsługują Tab, Enter i Spację. Kliknięcie day/night w Vampire
wraca do **Solarized Dark**, a kolejne kliknięcia zachowują dotychczasowy cykl.
Wybór jest zapamiętywany lokalnie w tej samej przeglądarce dla danego adresu
aplikacji i odtwarzany po odświeżeniu (jeśli pamięć przeglądarki jest dostępna).
Flaga **PL/EN** za **A−/A+** zmienia
język GUI i przyszłych odpowiedzi AI, nie treść ćwiczeń ani stare wiadomości.
Po lewej są cztery zakładki: **Pliki projektu** (domyślna), **Zadanie**, **Czat**,
**Środowisko**; na dole wyłącznie **Konsola** i **Raport**.

[Szczegóły projektów, reguł i natywnego resume](docs/projects-native-locale-20261114.md).
To instrukcja obsługi kandydata, nie deklaracja zakończenia odbioru LIVE.

## Kurs zapisany w projekcie

Wybierz **Otwórz projekt** i wskaż plik `.paircoding.json`. Jeśli autor
rozpoczął już kurs, w zakładce **Zadanie** zobaczysz bieżącą lekcję.
W przeciwnym razie zacznij od **Rozpocznij sprint**.

W zakładce **Zadanie** otwórz **Spis zadań** nad tytułem lekcji. Możesz
wybrać rozdział, wpisać numer lub fragment tytułu i kliknąć wybrane zadanie.
Gdy jest tylko jeden wynik, możesz też nacisnąć Enter.
Numer odpowiada pozycji w kursie. PairCoach zapisze bieżące zmiany przed
przejściem. Powrót do lekcji otwiera Twoje pliki. **Dalej** w kursie
uporządkowanym szuka kolejnej nieodwiedzonej lekcji od wybranej pozycji,
a po dojściu do końca wraca do wcześniejszych luk. Samo otwarcie lekcji
nie zalicza zadania.

Jeśli rozwiązujesz tę samą lekcję w IntelliJ, zobacz
[konfigurację JUnit dla projektu w WSL](#junit-w-intellij-na-wsl).

Autor może umieścić pakiet z `curriculum.json`, `knowledge-index.json`
i katalogiem `tasks/` w `.pairCoding/learning-pack/` danego projektu.
Każda lekcja zawiera własne `settings.v2.json` oraz pliki źródłowe.
Przy pierwszym otwarciu lekcji PairCoach kopiuje je do katalogu roboczego
sprintu. Rozwiązania wzorcowe przechowuj poza pakietem ucznia.

Pole `"ordered": true` w `curriculum.json` oznacza, że **Dalej** respektuje
kolejność zadań w temacie i kolejność tematów wynikającą z listy zadań.
Nowy sprint domyślnie obejmuje wtedy wszystkie tematy i 1440 minut łącznie.
Bez tego pola obowiązuje dobór adaptacyjny. Jawne ustawienie serwera
`PAIRCOACH_LEARNING_PACK_PATH` ma pierwszeństwo przed pakietem projektu.
Gdy serwer i projekt nie wskazują pakietu, dostępny jest kurs REST / Spring.
Run i Test wymagają przygotowanego środowiska dla każdego użytego zestawu
zależności, w tym dla każdego wariantu pliku `pom.xml`.

## Sprint REST / Spring — Banc Mentor (gałąź feature)

1. Użyj gałęzi `feature/adaptive-interview-sprint`. Wymagany jest profil
   **java-maven-21** w Dockerze; prepare i start wykonaj według
   [istniejącej instrukcji](docs/windows-polyglot.md). Przy już przygotowanym
   profilu użyj jego konfiguracji, bez kolejnego prepare. Nie instaluj JDK/Mavena
   na hoście. Operator kandydata używa **http://127.0.0.1:18130/**; ten adres
   nie zastępuje domyślnego portu8080 ani istniejącej instancji18120.
2. Przed startem aplikacji ustaw `"character": "banc-mentor"` w
   `paircoach.config.json`; profil zawiera własny skill `lesson-feedback`.
   Ustawienia dostawcy pozostają wspólne. Nowe lekcje mają domyślnie
   włączoną asystę. Możesz ją wyłączyć w **Ustawieniach AI** danej lekcji.
3. **Utwórz projekt** w nowym, własnym folderze → **Zadanie** → **Sprint nauki**.
   Wybierz poziom startowy, minuty i co najmniej jeden temat, następnie
   **Rozpocznij sprint**. Sprint sam instaluje wybrane ćwiczenie w tym projekcie.
   Edytuj i poczekaj na ACK zapisu. W **Środowisko** poczekaj na rzeczywiste
   **Gotowy (READY)** profilu, następnie wybierz **Uruchom testy / Run Tests**.
   Zamierzony FAIL startera jest początkiem zadania, nie oceną umiejętności.
   Wynik pojawia się w panelu po zakończeniu testów. Dalsza edycja kodu
   unieważnia oznaczenie sukcesu dla bieżącej wersji. Przykład otwarty
   w poprzedniej próbie nie odsłania się sam w nowej.
   HTTP Main / **Uruchom program** wymaga osobno jawnego przygotowania
   instalacyjnego mostu HTTP NAT i zgodnego potwierdzenia silnika; demo18130
   tego nie przygotowuje. Gotowość testów nie oznacza gotowości HTTP Main.
4. **Dalej / Next** i **Łatwiejsze / Easier** wybierasz ręcznie: wynik testu
   nie przełącza zadania automatycznie. Powrót do wcześniejszego zadania
   zachowuje własny kod i historię; deklaracja „umiem” nie zastępuje PASSED.
   W rozmowie trener dostaje do 8 ostatnich wyników z danej próby.
   Jeśli najnowszy wynik dla aktualnej wersji wypadłby poza ten zakres,
   zajmuje miejsce najstarszego z ośmiu. Do kontekstu sprintu trafia do 12
   kolejnych propozycji oraz całe fragmenty materiału do 8 KiB. Trener
   otrzymuje liczbę pominiętych pozycji. Historia i lokalne podsumowanie
   zachowują wyniki wszystkich uruchomień.
5. Zachowaj cały folder projektu: `NAZWA.paircoding.json`, kod w
   `sprint-rest-spring-v1/tasks/<id>/` i stan/postęp w
   `.pairCoding/codex/state.json`. Po ponownym otwarciu tego samego pliku
   projektu wznów wstrzymaną pracę. **Zakończ** utrwala podsumowanie; panel
   **Raport** pokazuje wynik i poprzednie raporty, zapisane lokalnie pod
   `.pairCoding/codex/reports/<sessionId>/`. Dane te mogą zawierać Twój kod/czat;
   nie publikuj ich razem z aplikacją.

Materiały `learning-packs/rest-spring/` są **autorskim opracowaniem PairCoach**:
12 ćwiczeń / 5 tematów, nie import książki użytkownika. GUI dopuszcza wyłącznie
zadania oznaczone jako sprawdzone HTTP; referencje nie trafiają do ćwiczenia/AI.
**Wynik odbioru funkcji (2026-11-15):** przetestowany kod
`d072783a1e59c8ac52e6752e2d78ad538bd6fbfe`, instancja operatora
**http://127.0.0.1:18130/** (Ubuntu/WSL). Typecheck/build PASS;
**MATERIAL12/12**: startery celowo FAIL, referencje PASS na tych samych testach HTTP.
Pełny **TEST202 PASS, 190,675 s**: 15 kontroli GUI, trzy rzeczywiste Run w tym
samym przygotowanym obrazie, edycja/ACK, A→B→A z zachowaniem kodu i historii,
rzeczywisty Codex z bieżącym materiałem, reload i lokalny raport A+B.
ZIP tej rewizji sprawdzono bajtowo względem Git/manifestu (809 plików,
12 kompletów ćwiczeń i skill Banc, bez prywatnego stanu); 10 testów z rozpakowanej
paczki PASS. To odbiór tej funkcji na gałęzi feature, nie pełnego Zadania 9.

**Ograniczenia pozostają jawne:** podczas Finish wystąpił banner
`WORKSPACE_BUSY` / HTTP409 zapisu preferencji; raport A+B powstał poprawnie,
lecz GUI nie jest bezbłędne. Niezależny finish: **13 PASS / 2 FAIL** — istniejące
fixtures przełączenia folderu nie tworzą wymaganego trwałego projektu (test i guard
identyczne względem bazy Task2 `2e0e52f`; wykonanie na bazie NOT_RUN).
Końcowe asercje tych dwóch legacy testów nie zostały osiągnięte.
Osobny nowy `tests/sprint/late-snapshots.test.ts` na rewizji
`824d1fa8cb5b2e83842e83178b4672ad6e9a9c40`: **2 PASS / exit0 / 4,080 s**
(jedno wykonanie Node na Linux). Rzeczywisty trwały projekt, HTTP/WS i
`LiveBackend.sprintAction(harder)` A→B: opóźniony sukces/błąd transportu GET A
nie publikuje stanu ani nie przenosi cache/błędu do B; bieżący GET B działa.
To dowód tej wąskiej granicy, nie naprawa legacy fixtures ani pełny suite.
Produkt/config/materiały pozostają identyczne z przetestowanym kodem d072783;
nowy test i końcowe README nie wymagają powtórzenia GUI/build/12HTTP.
TEST201: pierwotnie **14 PASS / 1 FAIL środowiska** (brak domyślnego Chromium);
ten jeden przypadek osobno **1 PASS** z istniejącym Chromium i bibliotekami,
bez zmiany testu. Opening/currentness **31 PASS**, AC-103 **66 PASS**.
Pierwotny pełny GUI na starszej rewizji pozostaje INCOMPLETE; późniejszy PASS
go nie nadpisuje. Pełna bramka jakości nadal **audit BLOCKED / claim REJECTED**;
pełnego `npm test` ani natywnego Windows nie zweryfikowano w tym odbiorze.

## Trener AI i folder zadania

Po skonfigurowaniu dostawcy AI asysta jest domyślnie włączona w nowych folderach
i lekcjach ze wszystkich pakietów, także tych ze starszym `aiConsent: false`
w szablonie. Przy pierwszej instalacji obowiązuje wspólna wartość
`DEFAULT_EXERCISE_AI_CONSENT`. Przy powrocie obowiązuje zapisany wybór
z `.paircoach/settings.json`. W **Ustawieniach AI** możesz wyłączyć wysyłanie
wiadomości i dozwolonego kontekstu ćwiczenia do dostawcy. Zmiana lekcji,
zapis zgody i odświeżenie nie wysyłają starych pytań do modelu.

`READY` oznacza gotowość na nowe pytanie. Podczas analizy widać `THINKING`.
Gdy trener milczy, sprawdź komunikat nad edytorem lub w formularzu ustawień.

| Kod | Co się stało i co zrobić |
|---|---|
| `SETTINGS_UNCONFIRMED` | Nie udało się potwierdzić zapisu. Przy utracie odpowiedzi IDE raz sprawdza wynik tej samej operacji. Jeśli nadal jest nieznany, wybierz **Sprawdź wynik operacji**. |
| `COACH_CHAT_TIMEOUT` | Przez 10 s po wysłaniu pytania czat pozostał w `READY`. Sprawdź połączenie. IDE nie wysyła duplikatu. |
| `COACH_CODEX_TIMEOUT` / `COACH_RESPONSE_TIMEOUT` | Dostawca przekroczył limit czasu albo przez 35 s interfejs nie otrzymał wyniku analizy. Sprawdź stan połączenia i zadaj pytanie ponownie. |
| `SESSION_SYNC_TIMEOUT` | Sesja nie zsynchronizowała się przez 12 s. Wybierz **Połącz ponownie**. |
| `COACH_EMPTY_RESPONSE` | Trener zakończył analizę bez odpowiedzi. Zadaj pytanie ponownie. |
| `COACH_FILE_EXCLUDED` / `COACH_EDITOR_ANCHOR_LOST` | Plik jest poza kontekstem AI lub zmieniła się linia pytania. Zapytaj na czacie. |

Pierwsza potwierdzona edycja kodu albo pytanie na czacie uruchamia sesję.
Gdy testy bieżącej wersji kodu nie przejdą, IDE może pokazać dymek
„Lokalny wynik testów”. Przy liczbowym wyniku asercji JUnit porównuje
wartości oczekiwaną i otrzymaną. Przy błędzie kompilacji Javy wskazuje
wiersz w otwartym pliku i podpowiada, co w nim sprawdzić. Jeśli wynik
nadejdzie podczas pracy w innym oknie, po powrocie zobaczysz podpowiedź
dla nadal aktualnego pliku i wyniku. Te wskazówki działają w przeglądarce
również przy zatrzymanym zegarze i nie wymagają wysłania kodu do modelu.
Wyciszenie trenera i brak zgody AI wyłączają ją. Aby uzyskać analizę modelu, wpisz pytanie na czacie albo
komentarz w kodzie, np. `// AI: Dlaczego ten test nie przechodzi?`.

W otwartym projekcie treningowym przycisk **Otwórz folder…** nad drzewem plików pozwala wyklikać inne ćwiczenie bez restartu. Wybór zaczyna się w katalogu nadrzędnym obecnego zadania; dostępne są podfoldery, **Poziom wyżej**, **Otwórz ten folder** i **Anuluj**. Są to rzeczywiste katalogi backendu (przy backendzie w WSL — ścieżki WSL), bez importowania ani kopiowania plików. Zapis musi uzyskać ACK; aktywny program należy zatrzymać, a pisanie trenera przerwać przed przełączeniem. Profil języka/JDK pozostaje ten sam; jego zmiana nadal wymaga konfiguracji i restartu.

- **Codex:** ustaw `PAIRCOACH_COACH_PROVIDER=codex` i `PAIRCOACH_CODEX_EXE` na pełną ścieżkę do lokalnego, zalogowanego programu Codex. W Windows wymagany jest natywny `codex.exe`, nie plik `.cmd`. Raport końcowy korzysta z tego samego dostawcy. Nie dodawaj plików logowania do repozytorium.
- **Gemini:** ustaw `GEMINI_API_KEY` w środowisku serwera. Bez skonfigurowanego dostawcy aplikacja działa z wyłączonym trenerem.
- `PAIRCOACH_WORKSPACE_DIR` i `PAIRCOACH_DATA_DIR` nie otwierają automatycznie ćwiczenia przy starcie produktu; wybierz projekt i folder w GUI. Konfiguracja środowiska wykonania pozostaje odrębna.
- Run Main i Run Tests wymagają skonfigurowanych profili uruchamiania w ustawieniach projektu.

Szczegółowe polecenia PowerShell, konfiguracja Codexa i przebieg pierwszego zadania: [instrukcja Windows](docs/windows-start.md).

Gotowe wzorce nowych ćwiczeń Java, Spring Boot, JavaScript, TypeScript i Python: [szablony zadań](docs/templates/README.md).

Dziesięć zagadek z rozdziału Expressive Puzzlers: [java-puzzlers](java-puzzlers/README.md).

## Konfiguracja modelu Codex

Plik [paircoach.config.json](paircoach.config.json) w katalogu aplikacji:

```json
{
  "codex": {
    "tier": "auto",
    "model": "gpt-6.1-terra",
    "models": {
      "luna": "gpt-6-luna",
      "terra": "gpt-6.1-terra",
      "sol": "gpt-6.1-sol"
    },
    "reasoning_effort": "low"
  },
  "character": "default"
}
```

Wybór **Luna** w projekcie używa `gpt-6-luna`. W trybie **Auto** trener wybiera Lunę do krótkich próśb o komentarz, `gpt-6.1-terra` do zwykłej rozmowy i `gpt-6.1-sol` do trudniejszych zadań, takich jak diagnoza nieudanego uruchomienia. Zwykła rozmowa używa poziomu `low`, a trudniejsze pytania i raport używają `medium`.

Trener trwałego projektu zapisuje ID wątku i model. Może wznowić ten wątek przy kolejnym pytaniu skierowanym do tego samego modelu. Raport używa odrębnego `codex exec --ephemeral`. Obie ścieżki korzystają z logowania ChatGPT w lokalnym Codex CLI bez dodatkowego klucza API. Aplikacja jawnie wyłącza ComputerUse (`features.computer_use=false`).

Po zmianie pliku zrestartuj serwer. `PAIRCOACH_CONFIG` może wskazać inny plik JSON pełną ścieżką. `PAIRCOACH_CODEX_MODEL` wymusza dokładny model także przy zapisanym wyborze w projekcie. `PAIRCOACH_CODEX_REASONING_EFFORT` wymusza poziom rozumowania zarówno trenera, jak i raportu. PairCoach przekazuje te ustawienia jawnie. Błędna konfiguracja wyłącza dostawcę z komunikatem diagnostycznym.

W Windows plik konfiguracji znajduje się w rozpakowanym katalogu aplikacji, obok `package.json`. `PAIRCOACH_COACH_PROVIDER=codex` wybiera dostawcę, a `PAIRCOACH_CODEX_EXE` nadal wskazuje lokalny `codex.exe`.

## Kod i sprawdzenia

Pełny lokalny eksport do code review: uruchom **`python3 review.py`** z katalogu
aplikacji (lub wskaż pełną ścieżkę skryptu z innego katalogu). W `export/`
powstaną osobne serie Markdown:

- `FE_01.md` itd. obejmują kod interfejsu w `src/`, `index.html` i konfigurację Vite.
- `prodCode_01.md` itd. obejmują backend w `src/server/`, kod w `src/shared/`,
  skrypty uruchomieniowe i narzędziowe oraz konfigurację aplikacji, Dockera i runtime.
- `testCode_01.md` itd. obejmują `tests/`, konfigurację testową i skrypty testów oraz pokrycia.
- `docs_01.md` itd. obejmują pliki Markdown z eksportowanych ścieżek, w tym
  `docs/`, `README.md` i `ARCHITECTURE.md`.

Każda część ma najwyżej 2000 linii wraz z nagłówkami i metadanymi. Połącz części
danej serii w kolejności numerycznej, aby odtworzyć jej pełną treść.
Eksport zawiera ścieżkę, rozmiar i SHA-256 każdego pliku. Pliki nietekstowe
z eksportowanych katalogów kodu są zapisywane w całości jako Base64.
Kolejne uruchomienie zastępuje części eksportu i usuwa zbędne części
poprzedniego eksportu. Wystarczy Python 3.10+. Katalog `export/` jest
wykluczony z Gita.

- [Backend](src/server/): HTTP/WebSocket, pliki, kontrola zapisu, sesje, uruchamianie testów, raporty oraz dostawcy AI.
- [Interfejs](src/components/) i [klient transportu](src/services/LiveBackend.ts).
- [Kontrakt REST](src/shared/openapi.json) i [schemat WebSocket](src/shared/ws.schema.json).
- [Testy](tests/) oraz [opis ostatnich poprawek](docs/windows-coach-report-solarized.md).

Po `npm ci` są dwa poziomy testów. Polecenia wypisują czas wykonania.

| Polecenie | Zakres | Cel na WSL |
|---|---|---|
| `npm run test:smoke` | Monaco w Chromium, zapis i potwierdzenie, czat, podpowiedzi, uruchomienie trenera i budżet kontekstu | do 60 s |
| `npm test` | Smoke oraz codzienna regresja pracy ucznia. Obejmuje projekty, trenera, sesje, Run, raporty i reakcje na błędy. | do 5 min |

Smoke wymaga Chromium z Playwright (`npx playwright install chromium`).
Odpowiedzi trenera są kontrolowane i nie zużywają tokenów usługi.
Na WSL operator uruchamia standard przez `~/.local/bin/paircoach-test-full "$PWD"`,
który przygotowuje prywatny katalog tymczasowy i buduje interfejs.
Standard sprawdza Run, Stop i raporty z kontrolowanym transportem Dockera.
Rzeczywiste uruchomienie kodu i testów wymaga sprawdzenia w otwartym projekcie.
`npm run test:smoke -- --list` i `npm test -- --list` pokazują pliki wybrane
(`active`) i pozostające poza danym przebiegiem (`notRun`). Sam wybór plików
nie uruchamia testów. Przekroczenie celu czasowego nie wyłącza asercji.

Testy szczegółowe dobieraj do zmienianego modułu. Osobny test migracji
(`node --import tsx --test tests/workspace-identity-reboot/identity.test.ts`)
wymaga ścieżki `PAIRCOACH_IDENTITY_BASELINE` do wersji
`e9828e34a06222300a5c38ff751e6321bc9e2823` z zainstalowanymi zależnościami.
Po zmianie pakowania uruchom `node --test tests/runtime-packaging/source-closure.test.mjs`,
a po zmianie odtwarzania po awarii
`node --import tsx --test tests/snapshots/snapshot-crash.test.ts`.
Dobór codziennych testów opisuje `scripts/runtime-test-policy.mjs`.
Zachowanie interfejsu i trenera obejmujemy domyślnie. W katalogach
specjalistycznych do standardu trafiają przypadki z listy `productChecks`.
Quality Guard ma własną listę w `scripts/coverage-policy.mjs` i korzysta
z całego wykazu plików. Wynik standardu nie przesądza o wyniku audytu.

```sh
npm run typecheck
npx tsx --test tests/integration/coach-http.test.ts tests/integration/run-event-order.test.ts
```

Instrukcje i uruchomienia testów Windows znajdują się w [docs/WINDOWS.md](docs/WINDOWS.md). Testy wymagające konkretnego systemu, przeglądarki lub dostawcy AI mają osobne wymagania środowiskowe.

Oficjalna dokumentacja OpenAI: [tryb exec/--ephemeral](https://learn.chatgpt.com/docs/non-interactive-mode),
[logowanie ChatGPT](https://learn.chatgpt.com/docs/auth), [modele](https://learn.chatgpt.com/docs/models).
Dostępność `gpt-6.1-sol` zależy od konta; konfiguracja i `login status` nie dowodzą odpowiedzi modelu.
`--ephemeral` nie zapisuje plików sesji CLI, nie zastępuje logowania ani danych raportu aplikacji.

## Równoległa praca w IntelliJ

### JUnit w IntelliJ na WSL

**Zielony trójkąt nie uruchamia testu?** Odszukaj komunikat w tabeli.
Na pierwszej lekcji wielowątkowości sprawdziliśmy tę konfigurację w IntelliJ IDEA
2025.2.6 na Windows z projektem w Ubuntu/WSL (14.12.2026).

| Komunikat w konsoli | Co zrobić |
|---|---|
| `Failure of obtaining prefix`, `LocalEelDescriptor to EelPath` lub `default NIO FileSystem` | W konfiguracji JUnit zastąp krok **Build/Make** przez Maven `test-compile` według kroku 3. |
| `/bin/sh: 0: cannot open /tmp/…/bin/mvn: No such file` | Ustaw **Maven home path** z kroku 2. Ścieżka w `/tmp` jest tymczasowa. |
| `TestEngine with ID 'junit-jupiter' failed to discover tests` i niżej `ClassNotFoundException: course.ExerciseTest` | Poczekaj na zakończenie synchronizacji i ponów test. Jeśli błąd wróci, sprawdź oba katalogi klas według kroku 4. |
| `AssertionFailedError: WORKER_IDENTITY` w `ExerciseTest.java:11` | **JUnit uruchomił test.** To oczekiwany błąd w kodzie startowym lekcji 1/100. Przejdź do zadania. |

#### Konfiguracja zielonego trójkąta

1. **Otwórz folder bieżącej lekcji** z własnym `pom.xml` i `src/`. W kursie
   znajdziesz go pod `sprint-…/tasks/…`, np. `tasks/01-observe-worker-thread`.
   Folder `.pairCoding/learning-pack` zawiera szablony. W **File → Project Structure
   → Project** wybierz SDK z Ubuntu/WSL.
2. **Ustaw Maven z Ubuntu.** W **File → Settings → Build, Execution, Deployment
   → Build Tools → Maven** w polu **Maven home path** wybierz
   `\\wsl.localhost\Ubuntu\usr\share\maven`. **Wklej pełną ścieżkę UNC.**
   Polecenie `mvn -v` w Ubuntu wyświetla `Maven home: /usr/share/maven`.
   Wklejenie tej krótszej ścieżki do pola w Windows na tym stanowisku nie zadziałało.
   W **Importing** ustaw **JDK for importer → Use Project JDK**. W **Runner**
   odznacz **Delegate IDE build/run actions to Maven**. Zatwierdź ustawienia,
   w oknie **Maven** wybierz **Reload All Maven Projects** i poczekaj na koniec importu.
3. **Ustaw kompilację przed testem.** W **Run → Edit Configurations… → JUnit**
   wybierz dokładnie to, co uruchamiasz. Klasa `ExerciseTest` i metoda
   `ExerciseTest.observesDifferentFinishedThread` mają osobne konfiguracje.
   W **Before launch** usuń **Build/Make** i ewentualne Maven `install`.
   W prawym górnym rogu kliknij **Modify options**. Wybierz
   **Before Launch → Add before launch task → Run Maven Goal**.
   Wskaż `pom.xml` lekcji, wpisz samo
   **`test-compile`** i zatwierdź **Apply → OK**.
   [Zrzut menu IntelliJ 2025.2](https://resources.jetbrains.com/help/img/idea/2025.2/maven_run_config_run_goal.png)
4. **Uruchom test.** Jeśli po kompilacji IntelliJ wciąż nie znajduje klasy,
   sprawdź w katalogu lekcji, czy istnieją `target/test-classes/course/ExerciseTest.class`
   i `target/classes/course/Exercise.class`. Gdy oba istnieją, w poleceniu JUnit
   po `-classpath` powinny wystąpić oba katalogi — `target/test-classes` i
   `target/classes`. Sprawdź **Use classpath of module** (w tej lekcji
   `concurrency-kata`), odśwież pliki przez **Ctrl+Alt+Y** i ponów uruchomienie.
   W naszym przypadku przy ponownej próbie po zakończeniu importu obie ścieżki
   pojawiły się w poleceniu i JUnit wykonał test.

**Kolejne testy w tym projekcie.** Powtórz krok 3 w **Run → Edit Configurations…
→ Edit configuration templates… → JUnit**. Szablon obejmuje nowe konfiguracje.
Istniejące popraw oddzielnie. Dla **Application** uruchamiającej `main` użyj
celu **`compile`**. Każda lekcja otwarta jako osobny projekt ma własne ustawienia.

**Szybkie sprawdzenie poza IntelliJ.** W terminalu Ubuntu w folderze lekcji
z `pom.xml` możesz uruchomić tę samą metodę przez Maven. Samo `test-compile`
tylko kompiluje kod i testy.

```bash
mvn -Dtest='ExerciseTest#observesDifferentFinishedThread' test
```

Przed rozwiązaniem lekcji 1/100 oczekiwany wynik to `Tests run: 1, Failures: 1, Errors: 0`
oraz `WORKER_IDENTITY`. Maven kończy wtedy pracę z `BUILD FAILURE`, bo test wykrył
błąd w ćwiczeniu. Konfiguracja uruchamiania działa.

[Ustawianie celu Maven przed startem w IntelliJ](https://www.jetbrains.com/help/idea/2025.2/work-with-maven-goals.html)
· [Uprawnienia repozytorium Maven, import JUnit i uruchamianie main](docs/development-20261113.md#10-intellij--maven-w-wsl--sprawdzona-naprawa-14112026).

### Wspólne pliki lekcji

Możesz otworzyć ten sam folder zadania w PairCoding i IntelliJ. Źródła zapisane z IDE są normalnymi zmianami zewnętrznymi i trafiają do edytora przez istniejące uzgadnianie wersji; konflikt nie daje AI prawa do nadpisania nowszego kodu. `.idea`, `.git`, `target`, `.gitignore` oraz pliki `.iml`, `.ipr`, `.iws` są pomijane przy obserwowaniu zadania, budowie kontekstu AI, snapshotach i wejściu Run. Nie są usuwane ani przywracane do starszej wersji. Podpowiedzi semantyczne możesz wykorzystywać w IntelliJ; PairCoding pozostaje lekkim edytorem z lokalnymi podpowiedziami.

**PENDING_FINAL_QA** — pełny odbiór produktu pozostaje nieukończony; celowany pomiar poniżej nie zastępuje końcowej kontroli QA.

## Bounded platform coverage / MCP Quality Guard

After `npm ci` with Node >=22.22.0, run **`npm run coverage`** from the repository.
This command measures an explicit bounded subset, **not the full test suite**. It
uses c8/V8 plus tsx source maps, retains unexecuted production TS/TSX at zero,
and checks that every production inventory entry has exactly one LCOV record.
Expected output: `coverage/lcov.info`, `coverage-summary.json`, `coverage-final.json`,
`inventory.json` (individual exclusions and reasons), `selection.json` (selected,
and unselected files), and `measurement.json`. A failed test, timeout or missing
source is an error, not a PASS. The runner uses `test_timeout` from
`.quality-policy.json` and reserves time to publish coverage and the test witness.
On timeout it kills the owned process group
on POSIX (including SIGTERM-resistant descendants). Before returning, POSIX cleanup
confirms termination within an additional 2 s budget or fails; Linux zombies count
as terminated, while other POSIX systems conservatively require PID/group absence.
Nested lanes confirm only their direct runner; the outer owner confirms the group.
Windows uses taskkill /T /F
with a 2 s cleanup budget (best effort, not independently validated here). Detached processes that deliberately escape the group
and OS-level uninterruptible tasks are outside this guarantee. No further test
lane starts after a timeout. This starts no application server or Docker campaign. Reports and scratch
fixtures are local ignored artifacts (`coverage/`, `target/`).

Production boundary: all `src/`, all `scripts/`, `vite.config.ts` and the shipped
`java-puzzlers/prepare-tasks.mjs` utility. Dormant language/LSP code under `src/`
is retained. Exercises under `examples/`/`java-puzzlers/` (except that utility),
historical QA/research in `docs/`/`investigations/`, test sources/support and
`.d.ts` declarations are not platform runtime. No source is excluded for low
coverage or high complexity. New unclassified source files fail inventory.
Both suites select files without title filters. Retired LSP cases remain in Git history.

`.quality-policy.json` uses the same production roots. The Quality Guard Node
adapter runs `npm run coverage` once for both JavaScript and TypeScript in this
package. `.quality-runner.json` declares their shared LCOV report and the
`test:coverage` command for baseline checks. The MCP server's PATH needs
`node` and `npm` from your local Node installation. `test:coverage` uses the
same bounded tests and retirement filters through the canonical TS/native-MJS
lanes without c8. This
bounded profile is intentional under the owner's no-long-suite constraint;
any MCP gate applies only to that profile and is **not full-product acceptance**.
Use `get_usage`, `audit_project(refresh_coverage=true, mode="sonar")`, selected
`inspect_unit(mode="sonar")`, then `claim_quality_gate(mode="sonar")`; retain
actual REJECTED/BLOCKED and all NOT_RUN evidence. No thresholds are relaxed.

Coverage caveat: tsx emits compact JavaScript. V8 ranges remap to original TS/TSX,
but a line may count as executed while a branch on that line is not. Read LCOV
BRDA and branch metrics too; this measurement is not statement-level instrumentation.
