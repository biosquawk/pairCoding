# Telemetria wywołań trenera

Serwer rozdziela pomiar fizycznego wywołania w `ModelBudget` od wyniku decyzji w `CoachAdapter` lub końcowej publikacji w `ReportService`. Dzięki temu odpowiedź odrzucona przez walidator zachowuje zmierzone tokeny. Raport ponowiony liczy się osobno. Odczyt historii, który rzeczywiście wywołuje model drugi raz, tworzy drugi rekord. Operacje rozstrzygnięte całkowicie lokalnie nie tworzą rekordu modelu. Próby zakończone przed wysłaniem mogą mieć wynik błędu i niezmierzone użycie.

## Transport pod dashboard

W Visual Note Taker V2 dane trwałe są źródłem ponownych prób eksportu. `otlp.py` wysyła JSON przez OTLP/HTTP do `/v1/traces` i `/v1/metrics`, sprawdza potwierdzenie i rozróżnia częściową akceptację. `telemetry_outbox.py` odkłada eksport poza operację aplikacji. Dashboard VNT V2 czyta agregaty z **Prometheusa** i oś czasu z **Tempo**.

PairCoach wysyła do lokalnego kolektora ślady przez `/v1/traces` i zagregowane metryki przez `/v1/metrics`, oba jako `application/json`. Po każdej rozliczonej partii śladów wysyła aktualny snapshot `paircoach.coach.*`. Eksporter i lokalny `/metrics` korzystają z tych samych agregatów. Kolektor odbiera oba sygnały na jednym porcie i przekazuje je do Tempo oraz Prometheusa. Połączenie wykorzystuje OTLP/HTTP w sieci Compose bez dostępu do API PairCoach. Metryki mają etykiety o ograniczonej liczbie wartości. Identyfikator `traceId` do przejścia z tabeli tur do Tempo jest dostępny przez chronione API JSON.

```mermaid
sequenceDiagram
    participant A as CoachAdapter lub ReportService
    participant P as Dostawca
    participant B as ModelBudget
    participant S as Historia i outbox
    participant C as Kolektor OTLP
    A->>S: Przyjęta próba
    A->>P: Wywołanie w kontekście próby
    P->>B: Potwierdzenie lub brak pomiaru
    B->>S: Użycie powiązane z próbą
    P-->>A: Odpowiedź albo błąd
    A->>S: Wynik decyzji lub publikacji
    S-->>C: POST /v1/traces poza wykonaniem trenera
    S-->>C: POST /v1/metrics po rozliczeniu partii
    Note over S,C: Ponawiany jest sygnał bez końcowego potwierdzenia
```

## Uruchomienie

- Opcjonalny `PAIRCOACH_OTLP_ENDPOINT=http://127.0.0.1:4320` aktywuje eksporter. Akceptowane są adresy z literalnym `127.0.0.1` albo `[::1]`, bez poświadczeń, ścieżki i parametrów. Eksporter odrzuca przekierowania. Partia zawiera najwyżej 16 śladów i migawkę metryk, a oba żądania mają wspólny limit 2 s i ograniczone potwierdzenia. Kod `429`, odpowiedzi `5xx`, błędy transportu i niepoprawne potwierdzenia uruchamiają backoff do 60 s. Częściowa akceptacja i pozostałe kody są końcowe dla danej partii. Outbox zapamiętuje potrzebę ponowienia migawki metryk razem z usunięciem rozliczonych śladów. Po restarcie wysyła aktualne agregaty. W trakcie zamykania pozwala zakończyć już rozpoczętą partię, po czym podejmuje jedną próbę wysłania zaległej partii z limitem 2 s. Ta próba uwzględnia podpowiedzi, dla których 30-sekundowe okno jeszcze trwa.
- `PAIRCOACH_OBSERVABILITY_DIR` ustawia prywatny katalog stanu jednego serwera. Domyślnie ze standardowym portem jest to `~/.local/state/paircoach/observability-<port>`. Dla podanego przez host `dataDir` podkatalog nazywa się `coach-observability`. Przy porcie 0 bez jawnego katalogu lub `dataDir` historia jest wyłączona. Blokada właściciela zapobiega współdzieleniu kolejki przez równocześnie pracujące serwery.
- Opcjonalny `PAIRCOACH_LLM_PRICING` przyjmuje mapę JSON modelu na stawki USD za milion tokenów. Kształt wpisu to `{"gemini-2.5-flash":{"input":0,"cachedInput":0,"output":0}}`. Zera w przykładzie pokazują format. Wstaw faktyczne stawki właściwego konta i modelu. Serwer wylicza koszt dla PAYG ze znaną stawką i pełnym rozbiciem. Odczytuje stawkę modelu zwróconego przez dostawcę, a przy braku wpisu używa stawki modelu zamówionego. Prefiks Gemini `models/` jest pomijany. Kredyty subskrypcyjne korzystają z istniejącego szacowania PairCoach. Tryb bilingu CLI wynika z metadanych lokalnie użytego logowania. Brak rozpoznania daje `null`.
- Katalog historii mieści do dwóch plików po **2 MiB**. Nowsza wersja rekordu zastępuje starszą przy odczycie. Zapis kolejki zajmuje do **2 MiB**, a atomowa podmiana może jednocześnie użyć jednego pliku staging do **2 MiB**. Razem najwyżej **8 MiB** danych telemetrii plus pusta blokada i metadane systemu plików. Przy przepełnieniu wypada najstarszy segment lub najstarszy wpis kolejki. Pamięć przed zapisem przyjmuje do 256 rekordów. Uszkodzenie magazynu jest widoczne w `health`. Zwykła praca trenera może być kontynuowana. Przerwany `PENDING` jest zamykany jako `ABORTED / UNMEASURED` w czasie odzyskania historii. Zmierzony rekord bez wyniku zachowuje pomiar i otrzymuje `ABORTED`.

## Lokalny dashboard Grafany

Wymagany jest Docker z Compose v2. Stos uruchamia się na żądanie z checkoutu PairCoach.

```bash
npm run observability -- up
```

Po osiągnięciu gotowości polecenie wypisze adres dashboardu i przypisanie
`PAIRCOACH_OTLP_ENDPOINT=http://127.0.0.1:4320`. Ustaw tę zmienną w środowisku
serwera PairCoach przy jego następnym uruchomieniu. Domyślne porty to 3310
(Grafana), 3210 (Tempo), 9096 (Prometheus) i 4320 (OTLP). Można je zmienić przez
`PAIRCOACH_OBS_GRAFANA_PORT`, `PAIRCOACH_OBS_TEMPO_PORT`,
`PAIRCOACH_OBS_PROMETHEUS_PORT` i `PAIRCOACH_OBS_OTLP_PORT`. Wszystkie nasłuchują
wyłącznie na `127.0.0.1`. Lokalna rola Viewer może otwierać ślady w Explore.
Udostępniony dashboard jest zarządzany przez provisioning.

- `npm run observability -- status` pokazuje stan kontenerów, adresy i bajty
  zaalokowane w katalogach danych.
- `npm run observability -- down` usuwa kontenery i sieć. Ponowne `up` nadal
  zobaczy historię.
- `npm run observability -- clean` usuwa całą historię dashboardu oraz kontenery,
  sieć i wolumeny tego projektu Compose. Dane serwera PairCoach mają osobny cykl życia.

Dane leżą w `$XDG_STATE_HOME/paircoach/observability-stack`, domyślnie pod
`~/.local/state`. Compose ogranicza log każdego kontenera do dwóch plików po
10 MiB. Prometheus stosuje retencję 7 dni / 256 MB bloków i kompresję WAL.
Tempo przechowuje bloki przez 168 godzin i ogranicza rozmiar śladu oraz
tempo przyjmowania danych do 1 MiB/s z dopuszczalną serią 4 MiB. Retencja działa przy działającym stosie. Aktywne
bloki i WAL zajmują dodatkowe miejsce. Telemetria zewnętrzna Grafany i Tempo
jest wyłączona.

Dashboard liczy KPI z atrybutów spanów w Tempo, z filtrami sesji, dostawcy,
ćwiczenia i zakresu czasu. Suma kosztu i kredytów korzysta z osobnych
pól w miliardowych częściach jednostki. Tabela i API nadal używają wartości
z rekordu tury. Widoki per tura pokazują rozbicie tokenów,
bajtów i czasów. Tabela wyświetla do 500 wyników zapytania. W razie potrzeby
zawęź zakres czasu. Identyfikator śladu w tabeli otwiera Tempo w Explore.
Prometheus zachowuje agregaty serwera z OTLP i można go otworzyć z dashboardu.
Brak pomiaru lub mianownika może dać pusty panel.

Test stosu używa odrębnego projektu Compose, losowych portów i syntetycznych
tur `CoachTelemetry`. Uruchom go przez `bash scripts/observability-smoke.sh`.
Ustaw `PAIRCOACH_OBS_SMOKE_BROWSER=1`, aby sprawdzić w Chromium renderowanie
trzech wykresów. `PAIRCOACH_BROWSER` pozwala wskazać zainstalowany plik
wykonywalny przeglądarki.
Pułapka sprzątająca usuwa zasoby projektu i dane testowe również po błędzie.

## Odczyt

Trzy trasy to GET wymagające tego samego lokalnego nagłówka `Authorization: Bearer …` co pozostałe API. Obowiązuje sprawdzenie nagłówków Host i Origin. Odczyt lokalny i źródło JSON używają tokenu serwera. Opisane trasy działają również po zamknięciu projektu.

| Trasa | Zwraca |
|---|---|
| `/metrics` | Metryki Prometheusa z okna retencji. `calls_retained` według dostawcy i wyniku oraz `tokens_retained` według dostawcy i rodzaju tokenów są gauges, ponieważ starsze wpisy wygasają. Wskaźniki sesji w metrykach dotyczą ostatniej aktywnej sesji. |
| `/api/observability/sessions?limit=100` | Podsumowania do 200 sesji, od ostatniej aktywnej, oraz liczba dostępnych sesji i stan kolejki. |
| `/api/observability/calls?session=<hash>&limit=100&before=<ordinal>` | Najnowsze rekordy sesji. Użyj `nextBefore` jako opcjonalnego kursora. Pole `traceId` prowadzi do tego samego śladu w Tempo. |

Wszystkie podsumowania dotyczą zachowanych obserwacji. Brak wartości daje `null`, a nie zero. Dla kosztu i kredytów `priced` i `credited` wskazują, ile zakończonych obserwacji dodano do sumy. Znany koszt z części obserwacji nie stanowi pełnego rozliczenia.

- `wastedTokenRatio` to zmierzone tokeny zakończonych prób o wyniku ABORTED, VALIDATION_REJECTED, PROVIDER_ERROR albo TIMEOUT, jawnej pustej odpowiedzi SILENT z kodem COACH_EMPTY_RESPONSE, lub podpowiedzi powiązanej z edycją, podzielone przez wszystkie zmierzone tokeny zakończonych prób. Rekord spełniający dwa warunki liczy się raz.
- `warmCacheHitRatio` dzieli sumę tokenów z cache przez sumę wejściowych, tylko dla par ze znanymi wartościami. Uwzględnia kolejne tury w natywnym wątku. Dla tury bezstanowej wymaga wcześniejszej tury w tej samej sesji z tym samym dostawcą i zamówionym modelem w ciągu 10 minut. Raporty i ich ponowienia są poza tą miarą.
- `freshTokensPerAppliedAction` dzieli sumę znanych `freshPlusOutput` przez liczbę APPLIED i DELIVERED. `unknownFresh` pokazuje liczbę zakończonych prób, dla których wkład jest nieznany. Pośrednie DELIVERED z HISTORY_READ i podpowiedzi nadpisane przez edycję zachowują tokeny i są pomijane w liczbie akcji. APPLIED oznacza faktyczny zapis, zmianę historii lub wyciszenie.
- `supersededByEditMs` używa czasu od rozpoczęcia podpowiedzi do rozpoczęcia jawnej tury EDIT w tej samej sesji, ćwiczeniu i pliku. Granica to 30 000 ms włącznie. Podpowiedź w kolejce OTLP poczeka do końca tego okna lub do uzyskania powiązania.

`totalInput` to suma bajtów przekazanego tekstu wejściowego, instrukcji i schematu. Rozmiary sekcji stosują długość UTF-8 serializacji wartości obecnych w wejściu. Dla wejścia tekstowego rozmiary sekcji JSON wynoszą zero. Łączny rozmiar, instrukcje i schemat są nadal mierzone. Wewnętrzny narzut CLI oraz wznawiana przez nie historia nie są wydedukowane z tego pomiaru. `providerMs` obejmuje czas transportu, w tym odczyt wyjścia procesu CLI. Osobno są `authWaitMs` i całkowity czas do skutku w aplikacji. `providerReceipts` to liczba zaobserwowanych zdarzeń `turn.completed` Codexa. HTTP nie emituje tego zdarzenia. Wartość `ERROR_RECOVERY` oznacza także przerwę we wznawianiu po kosztownym trafieniu lub chybieniu cache. Użycie zgłoszone po przerwaniu raportu może uzupełnić trwały rekord. Wcześniej potwierdzony ślad OTLP jest migawką z chwili wysłania.

Identyfikatory wywołania, sesji, projektu, ćwiczenia, pliku, natywnego wątku i żądania dostawcy są skrótami. Klasyfikacja etykiet dopuszcza znane rodziny modeli, a pozostałe identyfikatory modeli skraca. Treść instrukcji, schematu i plików służy tylko do obliczenia długości i skrótów. Diagnostyka używa zamkniętej listy kodów. `.pairCoding/codex/token-usage.json` i jego kontrakt UI mają dalej dotychczasowe znaczenie.

## Trener przez OpenAI Responses API

Wybierz `PAIRCOACH_COACH_PROVIDER=openAiUrl` i ustaw `PAIRCOACH_HTTP_MODEL`.
`PAIRCOACH_HTTP_URL` jest pełnym adresem HTTPS endpointu Responses. Domyślna
wartość to `https://api.openai.com/v1/responses`. Klucz ustaw w `OPENAI_API_KEY`
lub wskaż inną nazwę zmiennej przez `PAIRCOACH_HTTP_API_KEY_ENV`.
Opcjonalnie ustaw `PAIRCOACH_HTTP_TIMEOUT_MS` i `PAIRCOACH_HTTP_REASONING_EFFORT`.
Domyślny limit pojedynczego żądania to 24 s.

Trener HTTP rozlicza jawne prośby jako PAYG. Każda tura jest bezstanowa.
W przypadku błędu następna jawna prośba może wykonać nową próbę. Poniższy
wpis pokazuje format cennika za milion tokenów w `PAIRCOACH_LLM_PRICING`.

```json
{"gpt-5.4-mini":{"input":0,"cachedInput":0,"output":0}}
```

Wstaw stawki swojego modelu i konta. Koszt pozostaje nieznany, gdy odpowiedź
dostawcy nie podaje tokenów z cache. Odpowiedź odrzucona po otrzymaniu pomiaru
zachowuje zużycie i kod diagnostyczny.

## Profile trenera i wybór połączenia

Edytuj `paircoach.config.json` w katalogu PairCoach. Sekcja `llm.profiles` ustala identyfikatory, etykiety, modele i poziomy reasoning dostępne w menu **Model trenera**. `llm.defaultProfile` wskazuje domyślną pozycję. Projekt zapamiętuje wybrany identyfikator. Zachowaj identyfikator, jeśli tylko zmieniasz nazwę lub model pod istniejącą pozycją. Po edycji konfiguracji uruchom ponownie instancję PairCoach.

Domyślny `llm.provider` to `codex`. PairCoach uruchamia lokalny Codex CLI z jego logowaniem subskrypcyjnym. Dla połączenia HTTP ustaw `llm.provider` na `openaiUrl`. W `llm.http` ustaw protokół `responses` lub `chat-completions`, pełny URL i nazwę zmiennej `apiKeyEnv`. Wartość klucza wpisz w `.env` obok pliku konfiguracyjnego, na przykład `OPENAI_API_KEY=...`. Istniejące zmienne środowiskowe `PAIRCOACH_*` mają pierwszeństwo przed odpowiadającymi im ustawieniami w pliku.

Przykład dla lokalnego serwera zgodnego z Chat Completions:

```json
{
  "provider": "openaiUrl",
  "defaultProfile": "local-35b",
  "profiles": [
    { "id": "local-35b", "label": "Lokalny 35B", "model": "id-modelu-w-lokalnym-serwerze" }
  ],
  "http": {
    "protocol": "chat-completions",
    "url": "http://127.0.0.1:8000/v1/chat/completions",
    "allowLoopbackHttp": true,
    "apiKeyEnv": null,
    "timeoutMs": 24000
  }
}
```

Ten obiekt zastępuje sekcję `llm`. Lokalny serwer musi przyjmować żądania z ustrukturyzowanym wyjściem JSON Schema. Pominięcie `reasoningEffort` na profilu HTTP pomija parametr reasoning w żądaniu. Zewnętrzny URL wymaga HTTPS i klucza. Opcja `allowLoopbackHttp` obejmuje wyłącznie adresy `127.0.0.1` i `[::1]`.

### Wybór połączenia w IDE

Menu **Połączenie z modelem** pozwala wybrać Codex CLI, Claude CLI lub URL API. Ustawienie z pliku obowiązuje po starcie serwera. Wybór z GUI obowiązuje w działającej instancji, także po odświeżeniu karty i zmianie projektu. Menu **Model trenera** nadal wybiera profil używany przez aktywne połączenie.

Podczas sprawdzenia lokalnego logowania CLI lub przygotowania konfiguracji URL w nagłówku widać pasek łączenia. Poprzednie połączenie pozostaje wybrane, jeśli przygotowanie nie powiedzie się. Sprawdzenie połączenia nie uruchamia zapytania do modelu. Po zmianie kolejna prośba trenera przechodzi przez ten sam port i te same reguły sesji, zapisu i raportów.

Claude CLI korzysta z lokalnej instalacji zalogowanej do Claude. PairCoach szuka programu w `~/.local/bin` i w `PATH`. Możesz podać jego pełną ścieżkę w `PAIRCOACH_CLAUDE_EXE`. Wybór uruchamia `claude auth status`, a pierwszą turę modelu wyzwala dopiero prośba do trenera. Adapter działa bezstanowo z ustrukturyzowanym wyjściem, wyłączonymi narzędziami sesji i lokalną walidacją decyzji PairCoach. [Dokumentacja Claude CLI](https://code.claude.com/docs/en/cli-reference)

Sekcja `llm.claude` w `paircoach.config.json` definiuje profile Claude i profil domyślny. Domyślna konfiguracja zawiera **Sonnet 5.6 low**, **medium** i **high** oraz **Haiku 5.5 medium** i **high**. W menu **Model trenera** są widoczne profile aktywnego połączenia. Projekt pamięta profil Claude niezależnie od profilu Codex CLI i URL API.

Pomiar rozróżnia odczyt z cache i koszt utworzenia cache. Tokeny zapisu do cache wchodzą do świeżego wejścia. Licznik kredytów PairCoach ma stawki dla Codex CLI. Dla Claude dostępna jest telemetria czasu i tokenów.


Opcjonalne pole `highlight` ma postać `{"pl":"Krótki opis po polsku", "en":"Short English description"}`. Działa w obu katalogach profili. Każda wersja językowa mieści do 120 znaków. Starsze konfiguracje pokazują samą nazwę. Przy Solu wartość około 2× względem Terry jest szacunkiem, a pomiary w [benchmarku 3.0.1](coach-model-benchmark-3.0.1.md) obejmują wyłącznie profile wskazane w tabeli.
