# Telemetria wywołań trenera

Serwer rozdziela pomiar fizycznego wywołania w `ModelBudget` od wyniku decyzji w `CoachAdapter` lub końcowej publikacji w `ReportService`. Dzięki temu odpowiedź odrzucona przez walidator zachowuje zmierzone tokeny. Raport ponowiony liczy się osobno. Odczyt historii, który rzeczywiście wywołuje model drugi raz, tworzy drugi rekord. Operacje rozstrzygnięte całkowicie lokalnie nie tworzą rekordu modelu. Próby zakończone przed wysłaniem mogą mieć wynik błędu i niezmierzone użycie.

## Transport pod dashboard

W Visual Note Taker V2 dane trwałe są źródłem ponownych prób eksportu. `otlp.py` wysyła JSON przez OTLP/HTTP do `/v1/traces` i `/v1/metrics`, sprawdza potwierdzenie i rozróżnia częściową akceptację. `telemetry_outbox.py` odkłada eksport poza operację aplikacji. Dashboard czyta agregaty z **Prometheusa** i oś czasu z **Tempo**.

PairCoach wysyła do lokalnego kolektora ślady przez `/v1/traces` i zagregowane metryki przez `/v1/metrics`, oba jako `application/json`. Po każdej rozliczonej partii śladów wysyła aktualny snapshot `paircoach.coach.*`. Eksporter i lokalny `/metrics` korzystają z tych samych agregatów. Kolektor w PR #2 może odbierać oba sygnały i udostępniać metryki Prometheusowi bez połączenia z API PairCoach i bez jego tokenu. Metryki mają etykiety o ograniczonej liczbie wartości. Identyfikator `traceId` do przejścia z tabeli tur do Tempo jest dostępny przez chronione API JSON.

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

- Opcjonalny `PAIRCOACH_OTLP_ENDPOINT=http://127.0.0.1:4318` aktywuje eksporter. Akceptowane są adresy z literalnym `127.0.0.1` albo `[::1]`, bez poświadczeń, ścieżki i parametrów. Eksporter odrzuca przekierowania. W przypadku innego układu sieciowego PR #2 powinien udostępnić port kolektora na loopback. Partia zawiera najwyżej 16 śladów i migawkę metryk, a oba żądania mają wspólny limit 2 s i ograniczone potwierdzenia. Kody `429`, `502`, `503` i `504`, błędy transportu i niepoprawne potwierdzenia uruchamiają backoff do 60 s. Częściowa akceptacja i pozostałe kody są końcowe dla danej partii. Outbox zapamiętuje potrzebę ponowienia migawki metryk razem z usunięciem rozliczonych śladów. Po restarcie wysyła aktualne agregaty. W trakcie zamykania pozwala zakończyć już rozpoczętą partię, po czym podejmuje jedną próbę wysłania zaległej partii z limitem 2 s. Ta próba uwzględnia podpowiedzi, dla których 30-sekundowe okno jeszcze trwa.
- `PAIRCOACH_OBSERVABILITY_DIR` ustawia prywatny katalog stanu jednego serwera. Domyślnie ze standardowym portem jest to `~/.local/state/paircoach/observability-<port>`. Dla podanego przez host `dataDir` podkatalog nazywa się `coach-observability`. Przy porcie 0 bez jawnego katalogu lub `dataDir` historia jest wyłączona. Blokada właściciela zapobiega współdzieleniu kolejki przez równocześnie pracujące serwery.
- Opcjonalny `PAIRCOACH_LLM_PRICING` przyjmuje mapę JSON modelu na stawki USD za milion tokenów. Kształt wpisu to `{"gemini-2.5-flash":{"input":0,"cachedInput":0,"output":0}}`. Zera w przykładzie pokazują format. Wstaw faktyczne stawki właściwego konta i modelu. Serwer wylicza koszt dla PAYG ze znaną stawką i pełnym rozbiciem. Odczytuje stawkę modelu zwróconego przez dostawcę, a przy braku wpisu używa stawki modelu zamówionego. Prefiks Gemini `models/` jest pomijany. Kredyty subskrypcyjne korzystają z istniejącego szacowania PairCoach. Tryb bilingu CLI wynika z metadanych lokalnie użytego logowania. Brak rozpoznania daje `null`.
- Katalog historii mieści do dwóch plików po **2 MiB**. Nowsza wersja rekordu zastępuje starszą przy odczycie. Zapis kolejki zajmuje do **2 MiB**, a atomowa podmiana może jednocześnie użyć jednego pliku staging do **2 MiB**. Razem najwyżej **8 MiB** danych telemetrii plus pusta blokada i metadane systemu plików. Przy przepełnieniu wypada najstarszy segment lub najstarszy wpis kolejki. Pamięć przed zapisem przyjmuje do 256 rekordów. Uszkodzenie magazynu jest widoczne w `health`. Zwykła praca trenera może być kontynuowana. Przerwany `PENDING` jest zamykany jako `ABORTED / UNMEASURED` w czasie odzyskania historii. Zmierzony rekord bez wyniku zachowuje pomiar i otrzymuje `ABORTED`.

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
- `freshTokensPerAppliedAction` dzieli sumę znanych `freshPlusOutput` przez liczbę APPLIED i DELIVERED. `unknownFresh` pokazuje liczbę zakończonych prób, dla których wkład jest nieznany. Rozliczony krok HISTORY_READ zachowuje własny wynik i tokeny, ale jego pośrednie DELIVERED jest pomijane w liczbie akcji. APPLIED oznacza faktyczny zapis, zmianę historii lub wyciszenie.
- `supersededByEditMs` używa czasu od rozpoczęcia podpowiedzi do rozpoczęcia jawnej tury EDIT w tej samej sesji, ćwiczeniu i pliku. Granica to 30 000 ms włącznie. Podpowiedź w kolejce OTLP poczeka do końca tego okna lub do uzyskania powiązania.

`totalInput` to suma bajtów przekazanego tekstu wejściowego, instrukcji i schematu. Rozmiary sekcji stosują długość UTF-8 serializacji wartości obecnych w wejściu. Dla wejścia tekstowego rozmiary sekcji JSON wynoszą zero. Łączny rozmiar, instrukcje i schemat są nadal mierzone. Wewnętrzny narzut CLI oraz wznawiana przez nie historia nie są wydedukowane z tego pomiaru. `providerMs` obejmuje czas transportu, w tym odczyt wyjścia procesu CLI. Osobno są `authWaitMs` i całkowity czas do skutku w aplikacji. `providerReceipts` to liczba zaobserwowanych zdarzeń `turn.completed` Codexa. HTTP nie emituje tego zdarzenia. Wartość `ERROR_RECOVERY` oznacza także przerwę we wznawianiu po kosztownym trafieniu lub chybieniu cache. Użycie zgłoszone po przerwaniu raportu może uzupełnić trwały rekord. Wcześniej potwierdzony ślad OTLP jest migawką z chwili wysłania.

Identyfikatory wywołania, sesji, projektu, ćwiczenia, pliku, natywnego wątku i żądania dostawcy są skrótami. Klasyfikacja etykiet dopuszcza znane rodziny modeli, a pozostałe identyfikatory modeli skraca. Treść instrukcji, schematu i plików służy tylko do obliczenia długości i skrótów. Diagnostyka używa zamkniętej listy kodów. `.pairCoding/codex/token-usage.json` i jego kontrakt UI mają dalej dotychczasowe znaczenie.
