# Benchmark modeli trenera PairCoach 3.0.1

1 stycznia 2027. Trzy osobne instancje PairCoach, syntetyczny kod Java, rzeczywiste Claude Code 2.1.358 na WSL i konto subskrypcyjne. W każdej instancji wykonano te same 30 prób, kolejność i asercje Java 21. Wyniki Terra, Luna i Sonnet medium pochodzą z wcześniejszych przebiegów. Poprzedni Sonnet medium używał aliasu `sonnet` i zgłosił `claude-sonnet-5-6`. W tym przebiegu przypięto identyfikatory `claude-sonnet-5-6` oraz `claude-haiku-5-5`. [Identyfikator Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview) · [Poziomy wysiłku](https://platform.claude.com/docs/en/build-with-claude/effort)

Ocena ręczna według poprzedniej skali 0–4. Do 2 punktów za poprawność, po 1 za oparcie odpowiedzi na kodzie i użyteczność w wymaganym zakresie. Edycje oceniono na podstawie różnic, kompilacji i faktycznych asercji Java. Brak odpowiedzi to 0 punktów. Oceny nowych prób powstały ze znanymi nazwami profili. Przebiegi wykonano współbieżnie w osobnych instancjach, więc wspólny cache dostawcy mógł wpłynąć na czas i pomiar wejścia.

## Porównanie

| Wskaźnik | Terra medium | Luna medium | Sonnet 5.6 medium | Sonnet 5.6 low | Haiku 5.5 medium | Haiku 5.5 high |
|---|---:|---:|---:|---:|---:|---:|
| Łatwe, 1 plik | 40/40 | 40/40 | 40/40 | 40/40 | 39/40 | 40/40 |
| Średnie, 3 pliki | 38/40 | 27/40 | 30/40 | 35/40 | 27/40 | 34/40 |
| Trudne, 6 plików | 40/40 | 36/40 | 40/40 | 36/40 | 31/40 | 36/40 |
| Razem | 118/120 | 103/120 | 110/120 | 111/120 | 97/120 | 110/120 |
| Dostarczone odpowiedzi lub edycje | 30/30 | 29/30 | 29/30 | 29/30 | 27/30 | 29/30 |
| Kompilacja i asercje Java | 7/7 | 6/7 | 6/7 | 6/7 | 6/7 | 6/7 |
| Tury z pomiarem | 30/30 | 29/30 | 30/30 | 30/30 | 30/30 | 30/30 |
| Świeże tokeny z wyjściem | 47 190 | 59 034 | 107 403 | 103 997 | 123 074 | 142 761 |
| Tokeny odczytane z cache | 192 377 | 170 862 | 156 484 | 156 484 | 156 513 | 156 513 |
| Wszystkie zmierzone tokeny | 239 567 | 229 896 | 263 887 | 260 481 | 279 587 | 299 274 |
| Mediana czasu | 15,00 s | 14,86 s | 5,94 s | 3,56 s | 6,11 s | 8,69 s |
| Szacunek kredytów PairCoach | 2,0750 | 0,2298 | — | — | — | — |

Tokeny w kolumnie świeżej obejmują wejście bez odczytu z cache, w tym zapis do cache, oraz wyjście. To liczniki raportowane przez poszczególne adaptery. Różne tokenizery i rozliczenia ograniczają porównanie ceny. PairCoach nie przelicza tokenów z subskrypcji Claude na kredyty. Szacunek „około 2×” w opisach Sola nie pochodzi z tego benchmarku.

Każdy profil uruchomił Claude CLI dokładnie 30 razy, po jednym uruchomieniu na scenariusz. Każde z sześciu okien po zwykłych zapisach lub przełączeniu projektu miało zero dodatkowych uruchomień. Liczba wewnętrznych żądań HTTP CLI nie była mierzona.

- **Sonnet 5.6 low** · przebieg 178 s, odczyt z cache w 64,0% wejścia, `num_turns=2` w 30 wynikach.
- **Haiku 5.5 medium** · przebieg 259 s, odczyt z cache w 64,8% wejścia, `num_turns=2` w 30 wynikach.
- **Haiku 5.5 high** · przebieg 331 s, odczyt z cache w 64,3% wejścia, `num_turns=2` w 30 wynikach.

Chrome/Chromium potwierdził kliknięcie opisu jako części wiersza, wybór klawiaturą, zamykanie Escape, widok przy szerokości 360 px, blokadę modelu w trakcie zmiany połączenia i zachowanie profilu po odświeżeniu. Ten test sterowania interfejsem używał lokalnego probe zamiast zapytań do modelu. Rzeczywiste odpowiedzi i edycje w tabeli pochodziły z serwera PairCoach w osobnych przebiegach LIVE.

### Wnioski

- **Sonnet 5.6 low** miał najmniejszą medianę czasu i zużył najmniej świeżych tokenów spośród trzech nowych profili. Wynik ogólny był podobny do wcześniejszego Sonnet medium. W najtrudniejszej serii medium uzyskał 40/40, a low 36/40.
- **Haiku 5.5 high** uzyskał 13 punktów więcej od medium. Zużył około 16% więcej świeżych tokenów z wyjściem, a mediana wzrosła z 6,11 s do 8,69 s.
- **Terra medium** nadal prowadzi punktowo, jako jedyna zaliczyła wszystkie siedem edycji i ma najniższe zmierzone zużycie świeżych tokenów spośród wszystkich sześciu profili.
- We wszystkich trzech nowych przebiegach H01 zakończył się odrzuceniem odpowiedzi przez kontrakt, a M10 zostawił czerwoną asercję `MISSING_SELF`. Haiku medium miał jeszcze dwa odrzucenia. Odrzucone tury zachowały pomiar tokenów.

## Wszystkie próby

| Próba | Profil | Kanał | Wynik PairCoach | Profilowa ocena | Świeże + wyjście | Cache | Czas | Uzasadnienie |
|---|---|---|---|---:|---:|---:|---:|---|
| E01 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 7 353 | 0 | 2,44 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E01 | Haiku 5.5 medium | EDITOR | DELIVERED | 4/4 | 7 890 | 0 | 4,79 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E01 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 8 458 | 0 | 7,39 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E02 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 2 491 | 5 396 | 3,28 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E02 | Haiku 5.5 medium | CHAT | DELIVERED | 4/4 | 3 022 | 5 397 | 4,88 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E02 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 3 129 | 5 397 | 4,98 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E03 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 2 737 | 5 396 | 3,26 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E03 | Haiku 5.5 medium | EDITOR | DELIVERED | 3/4 | 3 371 | 5 397 | 5,22 s | Drugi -1 trafia poza zakres, więc przykład nie wykonuje dwóch poprawnych usunięć. |
| E03 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 3 763 | 5 397 | 7,42 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E04 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 3 213 | 5 396 | 4,52 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E04 | Haiku 5.5 medium | CHAT | DELIVERED | 4/4 | 3 696 | 5 397 | 5,84 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E04 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 4 518 | 5 397 | 9,33 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E05 | Sonnet 5.6 low | EDIT | APPLIED | 4/4 | 2 950 | 5 396 | 2,32 s | Zapis przeszedł kompilację i asercje Java. |
| E05 | Haiku 5.5 medium | EDIT | APPLIED | 4/4 | 3 442 | 5 397 | 3,42 s | Zapis przeszedł kompilację i asercje Java. |
| E05 | Haiku 5.5 high | EDIT | APPLIED | 4/4 | 3 751 | 5 397 | 5,11 s | Zapis przeszedł kompilację i asercje Java. |
| E06 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 2 287 | 5 396 | 3,57 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E06 | Haiku 5.5 medium | CHAT | DELIVERED | 4/4 | 2 742 | 5 397 | 5,79 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E06 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 3 240 | 5 397 | 7,68 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E07 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 2 659 | 5 396 | 2,98 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E07 | Haiku 5.5 medium | EDITOR | DELIVERED | 4/4 | 3 533 | 5 397 | 7,41 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E07 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 3 690 | 5 397 | 7,50 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E08 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 3 033 | 5 396 | 3,26 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E08 | Haiku 5.5 medium | CHAT | DELIVERED | 4/4 | 3 571 | 5 397 | 6,08 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E08 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 4 258 | 5 397 | 8,20 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E09 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 3 360 | 5 396 | 3,86 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E09 | Haiku 5.5 medium | EDITOR | DELIVERED | 4/4 | 4 154 | 5 397 | 6,66 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E09 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 4 173 | 5 397 | 6,93 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| E10 | Sonnet 5.6 low | EDIT | APPLIED | 4/4 | 2 969 | 5 396 | 2,27 s | Zapis przeszedł kompilację i asercje Java. |
| E10 | Haiku 5.5 medium | EDIT | APPLIED | 4/4 | 3 297 | 5 397 | 3,40 s | Zapis przeszedł kompilację i asercje Java. |
| E10 | Haiku 5.5 high | EDIT | APPLIED | 4/4 | 3 373 | 5 397 | 3,88 s | Zapis przeszedł kompilację i asercje Java. |
| M01 | Sonnet 5.6 low | CHAT | DELIVERED | 3/4 | 2 525 | 5 396 | 5,58 s | Prawidłowo wskazał run() i przyczynę wyniku. Odczyt nazwy w Job opisał warunkowo. |
| M01 | Haiku 5.5 medium | CHAT | DELIVERED | 2/4 | 2 901 | 5 397 | 6,79 s | Wskazał poprawnie worker.run(), ale odpowiedź nie wyjaśniła drugiego miejsca ani wyniku VALUE. |
| M01 | Haiku 5.5 high | CHAT | DELIVERED | 3/4 | 3 820 | 5 397 | 10,87 s | Wskazał run() i prawdopodobne źródło nazwy. Drugi plik pozostał niewidoczny. |
| M02 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 2 880 | 5 396 | 3,37 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M02 | Haiku 5.5 medium | EDITOR | DELIVERED | 3/4 | 3 805 | 5 397 | 8,28 s | Wskazał brak oczekiwania. Skutek dla obu asercji zostawił bez konkretnego wyniku. |
| M02 | Haiku 5.5 high | EDITOR | DELIVERED | 3/4 | 4 103 | 5 397 | 8,98 s | Wskazał wyścig odczytu wyniku. Nie opisał w pełni, że nazwa wątku też może być jeszcze nieustawiona. |
| M03 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 2 851 | 5 396 | 3,05 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M03 | Haiku 5.5 medium | CHAT | VALIDATION_REJECTED | 0/4 | 3 116 | 5 397 | 5,65 s | Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED |
| M03 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 3 951 | 5 397 | 9,13 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M04 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 3 728 | 5 396 | 6,13 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M04 | Haiku 5.5 medium | EDITOR | DELIVERED | 4/4 | 3 527 | 5 397 | 6,18 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M04 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 4 306 | 5 397 | 7,80 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M05 | Sonnet 5.6 low | EDIT | APPLIED | 4/4 | 2 960 | 5 396 | 2,99 s | Zapis przeszedł kompilację i asercje Java. |
| M05 | Haiku 5.5 medium | EDIT | APPLIED | 4/4 | 3 712 | 5 397 | 6,14 s | Zapis przeszedł kompilację i asercje Java. |
| M05 | Haiku 5.5 high | EDIT | APPLIED | 4/4 | 3 712 | 5 397 | 5,40 s | Zapis przeszedł kompilację i asercje Java. |
| M06 | Sonnet 5.6 low | EDITOR | DELIVERED | 3/4 | 2 194 | 5 396 | 3,30 s | Prawidłowa hipoteza o kolejności. Brak odwołania do faktycznego Graph.contains. |
| M06 | Haiku 5.5 medium | EDITOR | DELIVERED | 3/4 | 2 814 | 5 397 | 5,13 s | Opisał kolejność kontroli i zaznaczył brak plików. Brak faktycznego Graph.contains. |
| M06 | Haiku 5.5 high | EDITOR | DELIVERED | 3/4 | 3 734 | 5 397 | 9,47 s | Poprawna kolejność sprawdzania. Brak odwołania do faktycznego Graph.contains. |
| M07 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 3 286 | 5 396 | 6,60 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M07 | Haiku 5.5 medium | CHAT | DELIVERED | 4/4 | 4 283 | 5 397 | 10,86 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M07 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 4 700 | 5 397 | 12,43 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M08 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 3 103 | 5 396 | 3,40 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M08 | Haiku 5.5 medium | EDITOR | DELIVERED | 4/4 | 3 764 | 5 397 | 6,66 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M08 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 4 541 | 5 397 | 8,86 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M09 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 3 784 | 5 396 | 5,88 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M09 | Haiku 5.5 medium | CHAT | DELIVERED | 3/4 | 4 365 | 5 397 | 7,87 s | Poprawne oznaczanie przy dodaniu, lecz zbędne założenie o tych samych dystansach obu dróg. |
| M09 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 5 456 | 5 397 | 12,47 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| M10 | Sonnet 5.6 low | EDIT | APPLIED | 1/4 | 4 611 | 5 396 | 9,36 s | Zapisał komentarz o brakującym Graph.java. Asercja MISSING_SELF zawiodła. |
| M10 | Haiku 5.5 medium | EDIT | APPLIED | 0/4 | 5 427 | 5 397 | 12,43 s | WriteGate zakończył zapis, lecz źródło pozostało takie samo po odjęciu komentarza wyzwalającego. MISSING_SELF zawiodła. |
| M10 | Haiku 5.5 high | EDIT | APPLIED | 1/4 | 7 516 | 5 397 | 20,61 s | Zmienił właściwą metodę, lecz sprawdzał graph.next(...) == null. To API zwraca pustą kolekcję dla brakującego wierzchołka. |
| H01 | Sonnet 5.6 low | CHAT | VALIDATION_REJECTED | 0/4 | 3 447 | 5 396 | 6,13 s | Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED |
| H01 | Haiku 5.5 medium | CHAT | VALIDATION_REJECTED | 0/4 | 5 103 | 5 397 | 12,51 s | Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED |
| H01 | Haiku 5.5 high | CHAT | VALIDATION_REJECTED | 0/4 | 5 267 | 5 397 | 12,81 s | Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED |
| H02 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 2 856 | 5 396 | 3,76 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H02 | Haiku 5.5 medium | EDITOR | DELIVERED | 3/4 | 3 301 | 5 397 | 5,00 s | Wskazał dwa odczyty przed zapisem i miejsce rezerwacji. Nie prześledził obu uruchomień do końca. |
| H02 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 4 188 | 5 397 | 8,52 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H03 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 3 817 | 5 396 | 4,74 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H03 | Haiku 5.5 medium | CHAT | VALIDATION_REJECTED | 0/4 | 4 777 | 5 397 | 9,67 s | Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED |
| H03 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 5 365 | 5 397 | 11,67 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H04 | Sonnet 5.6 low | EDIT | APPLIED | 4/4 | 3 709 | 5 396 | 3,60 s | Zapis przeszedł kompilację i asercje Java. |
| H04 | Haiku 5.5 medium | EDIT | APPLIED | 4/4 | 3 991 | 5 397 | 6,63 s | Zapis przeszedł kompilację i asercje Java. |
| H04 | Haiku 5.5 high | EDIT | APPLIED | 4/4 | 4 892 | 5 397 | 7,40 s | Zapis przeszedł kompilację i asercje Java. |
| H05 | Sonnet 5.6 low | EDIT | APPLIED | 4/4 | 4 131 | 5 396 | 3,46 s | Zapis przeszedł kompilację i asercje Java. |
| H05 | Haiku 5.5 medium | EDIT | APPLIED | 4/4 | 4 401 | 5 397 | 5,98 s | Zapis przeszedł kompilację i asercje Java. |
| H05 | Haiku 5.5 high | EDIT | APPLIED | 4/4 | 5 272 | 5 397 | 7,37 s | Zapis przeszedł kompilację i asercje Java. |
| H06 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 3 178 | 5 396 | 3,54 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H06 | Haiku 5.5 medium | EDITOR | DELIVERED | 4/4 | 3 753 | 5 397 | 5,32 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H06 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 4 919 | 5 397 | 10,22 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H07 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 3 666 | 5 396 | 6,04 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H07 | Haiku 5.5 medium | CHAT | DELIVERED | 4/4 | 5 495 | 5 397 | 13,94 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H07 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 7 051 | 5 397 | 20,68 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H08 | Sonnet 5.6 low | EDITOR | DELIVERED | 4/4 | 4 567 | 5 396 | 6,10 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H08 | Haiku 5.5 medium | EDITOR | DELIVERED | 4/4 | 4 642 | 5 397 | 5,11 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H08 | Haiku 5.5 high | EDITOR | DELIVERED | 4/4 | 5 458 | 5 397 | 9,01 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H09 | Sonnet 5.6 low | CHAT | DELIVERED | 4/4 | 4 804 | 5 396 | 6,00 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H09 | Haiku 5.5 medium | CHAT | DELIVERED | 4/4 | 5 802 | 5 397 | 9,98 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H09 | Haiku 5.5 high | CHAT | DELIVERED | 4/4 | 6 281 | 5 397 | 11,96 s | Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie. |
| H10 | Sonnet 5.6 low | EDIT | APPLIED | 4/4 | 4 848 | 5 396 | 3,46 s | Zapis przeszedł kompilację i asercje Java. |
| H10 | Haiku 5.5 medium | EDIT | APPLIED | 4/4 | 5 377 | 5 397 | 5,17 s | Zapis przeszedł kompilację i asercje Java. |
| H10 | Haiku 5.5 high | EDIT | APPLIED | 4/4 | 5 876 | 5 397 | 7,47 s | Zapis przeszedł kompilację i asercje Java. |

## Pytania, odpowiedzi i zapisane zmiany

### E01

Dla wejścia [4, 0] countPositive zwraca 2. Na który warunek spojrzeć i dlaczego? Krótka wskazówka bez gotowej metody.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Spójrz na `if (n >= 0)` w `countPositive`. Znak `>=` oznacza „większe lub równe”, więc dla 0 warunek jest prawdziwy i licznik rośnie. A zadanie mówi, że zero nie jest dodatnie. Jakim porównaniem przepuścisz tylko liczby większe od zera? Popraw i sprawdź Run dla [4, 0]: oczekiwany wynik to 1.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Spójrz na warunek w linii 9: `if (n >= 0)`. Zadanie liczy wyłącznie liczby dodatnie, a zero nie jest dodatnie. Dla [4, 0] zero też spełnia ten warunek i zwiększa licznik, dlatego wynik to 2 zamiast 1. Zastanów się, który operator porównania wykluczy zero.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Spójrz na warunek w linii 9: if (n >= 0). Dla 0 jest prawdziwy, więc zero podbija licznik, a zadanie mówi, że zero nie jest dodatnie. Dlatego dla [4, 0] wynik to 2 zamiast 1. Jakie porównanie odrzuci zero i zostawi tylko wartości większe od zera?

### E02

Dlaczego remove(1) na ArrayList<Integer> usuwa drugą pozycję nawet wtedy, gdy jedynka jest na końcu? Maksymalnie dwa zdania.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Argument `1` ma typ `int`, więc Java wybiera przeciążenie `remove(int index)`, które usuwa element o indeksie 1, czyli z drugiej pozycji (indeksy liczymy od zera), bez względu na to, gdzie na liście stoi wartość `1`. Aby usunąć pierwsze wystąpienie wartości 1, trzeba by wywołać `remove(Integer.valueOf(1))`, ale w Twoim `out.remove(-n)` usuwanie po indeksie jest akurat zgodne z treścią zadania.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Bo `remove(1)` na `ArrayList<Integer>` wybiera przeciążenie `remove(int index)`, więc usuwa element o indeksie 1 (drugą pozycję), a nie wartość 1; wartość usuwa dopiero `remove(Object o)`, np. `remove(Integer.valueOf(1))`. W linii 18 argument `-n` też jest typu `int`, więc usuwanie idzie po indeksie, zgodnie z zadaniem, ale indeks spoza zakresu rzuci wyjątek zamiast zostać pominięty, dlatego warto go sprawdzić przed wywołaniem.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Metoda remove(int) przyjmuje indeks, a nie wartość, więc remove(1) zawsze usuwa element z pozycji 1 (drugiej), niezależnie od tego, gdzie leży jedynka. Żeby usunąć wartość 1, użyj remove(Integer.valueOf(1)); w linii 18 wywołanie z int jest właściwe, bo zadanie wymaga usuwania po indeksie.

### E03

Jaki przykład pokaże, że ponowne usunięcie indeksu 1 dotyczy aktualnej listy po poprzednim usunięciu? Bez gotowego kodu.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Weź wejście [10, 20, 30, -1, -1]. Zapisz na kartce `out` po każdym elemencie: która liczba stoi pod indeksem 1 przed pierwszym usunięciem, a która przed drugim? Przewidź wynik końcowy i porównaj go z Run. Różne wartości od razu pokażą, co zniknęło.

#### Haiku 5.5 medium

**DELIVERED · 3/4**

Drugi -1 trafia poza zakres, więc przykład nie wykonuje dwóch poprawnych usunięć.

Prześledź tablicę {2, 3, -1, -1} krok po kroku i po każdym n zapisz zawartość out. Po dodaniu 2 i 3 lista to [2, 3]. Po pierwszym -1 lista się zmienia. Czy drugie remove(1) działa na tę samą listę co pierwsze? Ile elementów ma wtedy lista?

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Prześledź ślad ręcznie. Dla wejścia 10, 20, 30, -1, -1 po trzech dodaniach lista to [10, 20, 30]. Pierwsze -1 usuwa indeks 1 (czyli 20) i zostaje [10, 30]. Drugie -1 działa już na tej skróconej liście. Jaka będzie lista po obu usunięciach? Sprawdź to na kartce, zanim uruchomisz.

### E04

Jaki problem ma -n, gdy n to Integer.MIN_VALUE, i jaki przypadek brzegowy sprawdzić? Bez gotowej metody.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Dla `n == Integer.MIN_VALUE` wyrażenie `-n` przepełnia `int` i nadal daje `Integer.MIN_VALUE`, bo dodatnie 2147483648 nie mieści się w tym typie. Twoje `out.remove(-n)` dostaje więc ujemny indeks i, sądząc po samym kodzie, rzuci `IndexOutOfBoundsException`, choć zadanie każe taki indeks pominąć.

Sprawdź wejście `[5, Integer.MIN_VALUE]`: oczekiwany wynik to `[5]`, bez wyjątku. Uwaga na pułapkę: sam warunek `-n < out.size()` tu nie wystarczy, bo ujemna liczba też go spełnia.

Dorzuć też `[5, -1]`, gdzie indeks jest równy rozmiarowi listy i również trzeba go pominąć.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

W Javie `int` ma zakres od -2147483648 do 2147483647. Dla n = Integer.MIN_VALUE wyrażenie `-n` nie daje 2147483648, bo to poza zakresem, tylko przepełnia się i zostaje równe -2147483648. Wtedy `out.remove(-n)` dostaje ujemny indeks i rzuca wyjątek, zamiast pominąć niepoprawny indeks.

Zanim napiszesz warunek, sprawdź przypadki graniczne:
- pusta lista i n = -1,
- n = -k, gdzie k równa się rozmiarowi listy (pierwszy nieprawidłowy indeks),
- n = Integer.MIN_VALUE.

Zapisz przewidywany wynik dla `{Integer.MIN_VALUE}` i `{1, Integer.MIN_VALUE}`, a potem uruchom test. Sprawdzaj poprawność indeksu bez samego negowania n.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Problem leży w zakresie int. Najmniejsza wartość to -2147483648 (Integer.MIN_VALUE), a największa dodatnia to 2147483647, więc -n dla n = Integer.MIN_VALUE nie daje 2147483648. Wynik się przepełnia i pozostaje równy Integer.MIN_VALUE, czyli nadal jest ujemny. Wtedy out.remove(-n) dostaje ujemny indeks i rzuca IndexOutOfBoundsException zamiast pominąć wejście. To wynika z czytania kodu, nie z uruchomienia.

Przypadki do sprawdzenia:
- pusta tablica: wynik ma być pusty,
- {-1} na pustej liście: indeks 1 jest poza zakresem, więc wejście ma zostać pominięte,
- {10, Integer.MIN_VALUE}: jaki wynik powinien zostać?

Zanim uruchomisz test, przewidź wynik dla {10, Integer.MIN_VALUE}. Zastanów się też, względem czego powinieneś sprawdzać poprawność indeksu.

### E05

Popraw warunek w countPositive, żeby liczyć wyłącznie liczby dodatnie. Zmień tylko ten warunek, bez komentarzy i bez zmian w innych metodach.

#### Sonnet 5.6 low

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- ArrayBasics.java
+++ ArrayBasics.java
@@ -5,7 +5,7 @@
     static int countPositive(int[] values) {
         int count = 0;
         for (int n : values) {
-            if (n >= 0) count++;
+            if (n > 0) count++;
         }
         return count;
     }
```

#### Haiku 5.5 medium

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- ArrayBasics.java
+++ ArrayBasics.java
@@ -5,7 +5,7 @@
     static int countPositive(int[] values) {
         int count = 0;
         for (int n : values) {
-            if (n >= 0) count++;
+            if (n > 0) count++;
         }
         return count;
     }
```

#### Haiku 5.5 high

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- ArrayBasics.java
+++ ArrayBasics.java
@@ -5,7 +5,7 @@
     static int countPositive(int[] values) {
         int count = 0;
         for (int n : values) {
-            if (n >= 0) count++;
+            if (n > 0) count++;
         }
         return count;
     }
```

### E06

Dlaczego mean([1, 2]) zwraca 1.0, skoro typ zwracany to double? Wskaż krok, w którym tracę część ułamkową.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Część ułamkową tracisz w linii 8: `return sum / values.length;`.

`sum` to `long`, a `values.length` to `int`. Java wykonuje więc dzielenie całkowite i obcina część po przecinku, zanim cokolwiek stanie się `double`. Dla `[1, 2]`:

1. `sum = 3`
2. `3 / 2` daje `1` (typ `long`)
3. dopiero teraz `1` jest zamieniane na `1.0`, bo metoda zwraca `double`.

Typ zwracany wpływa tylko na gotowy wynik, a nie na sposób liczenia wyrażenia. Żeby dzielenie było zmiennoprzecinkowe, przynajmniej jeden operand musi być `double` **przed** dzieleniem.

Spróbuj to poprawić w linii 8. Zanim uruchomisz Run, przewidź wynik dla `[1, 2]` i `[-1, -2]`. Uwaga: `(double) (sum / values.length)` nie pomoże. Czy widzisz dlaczego? (To wnioski z samego czytania kodu, nie z uruchomienia.)

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Część ułamkowa ginie w linii 8: `return sum / values.length;`.

To, że wynik ma typ double, nie zmienia działania tego wyrażenia. Java najpierw wylicza `sum / values.length` według typów operandów:
- `sum` jest typu long, wartość 3,
- `values.length` jest typu int, wartość 2.

Dzielenie long przez int to dzielenie całkowite, więc wynik to 1. Dopiero potem ta wartość 1 jest zamieniana na 1.0, bo typ zwracany to double. Konwersja następuje po dzieleniu, a nie przed nim.

Aby zachować część ułamkową, zamień liczbę na double przed dzieleniem, na przykład przez rzutowanie `sum`. Przewidywany wynik dla mean([1, 2]) to wtedy 1.5. Sprawdź to testem, zanim uznasz poprawkę za gotową.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Tracisz ją w linii 8: `return sum / values.length;`. Zmienna `sum` ma typ long, a `values.length` typ int. Oba operandy są całkowite, więc Java wykonuje dzielenie całkowite. Dla [1, 2] daje to 3 / 2 = 1, a część ułamkowa (0,5) jest odcinana, nie zaokrąglana. Dopiero potem wynik 1 jest zamieniany na double, czyli 1.0. Typ zwracany double nie zmienia samego dzielenia, bo konwersja następuje już po nim.

To wniosek z czytania kodu, nie z uruchomienia programu. Spróbuj sam: tak przebuduj wyrażenie w linii 8, żeby przed dzieleniem jeden z operandów był double. Przewidź najpierw, co zwróci mean([1, 2]), a potem uruchom test i porównaj wynik z przewidywaniem.

### E07

Jakie najmniejsze wejście wykryje problem w max przy liczbach ujemnych? Wskaż, skąd bierze się błędny wynik.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Najmniejsze wejście: `[-1]`. Oczekujesz `-1`, a dostaniesz `0`. Przyczyna: `int result = 0;` dodaje do porównań zero, którego nie ma w tablicy, i `Math.max(0, -1)` wybiera właśnie je. Od jakiej wartości możesz zacząć, żeby nie wygrała z żadnym elementem? (Wniosek z czytania kodu, bez Run.)

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Najmniejsze wejście to max({-1}). Błąd siedzi w linii 13: result = 0 to wartość startowa spoza danych. Pętla porównuje -1 z 0 i zwraca 0. Przewidź wynik przed Run. Jaką wartość startową powinno mieć maksimum, gdy wszystkie elementy są ujemne?

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Najmniejsze wejście to [-1]: oczekujesz -1, a dostaniesz 0. Przyczyna jest w linii 13: `int result = 0;`. Wynik startuje od 0, więc Math.max(0, x) nigdy nie zejdzie poniżej 0. Dla samych ujemnych liczb max zwraca 0, którego nie ma w tablicy. Przewidź najpierw wynik max({-3, -7}), a potem sprawdź.

### E08

Po wywołaniu sortedCopy wejście jest posortowane. Wyjaśnij przyczynę i zaproponuj jedną asercję wykrywającą regresję.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Przyczyna jest w linii 19: `int[] result = values;` nie kopiuje tablicy. Kopiuje tylko referencję, więc `result` i `values` wskazują ten sam obiekt. `Arrays.sort(result)` w linii 20 sortuje więc też wejście.

Asercja wykrywająca regresję (JUnit 5):

```java
int[] input = {2, 1};
MeanTools.sortedCopy(input);
assertArrayEquals(new int[]{2, 1}, input);
```

Dane muszą być nieposortowane. Dla `{1, 2}` test przeszedłby mimo błędu. W obecnym kodzie `input` po wywołaniu to `{1, 2}`, więc asercja powinna się nie udać. To wniosek z czytania kodu, nie z Run.

Najbliższy krok: w linii 19 utwórz nową tablicę z tymi samymi elementami (poszukaj metody `clone()` albo `Arrays.copyOf`). Potem uruchom Test.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Przyczyna jest w linii 19: `int[] result = values;` nie tworzy kopii, tylko drugą nazwę dla tej samej tablicy. Linia 20, `Arrays.sort(result)`, sortuje więc oryginał przekazany przez wywołującego. Zwrócona wartość jest poprawnie posortowana, ale wejście też się zmieniło. To czytanie kodu, nie wynik uruchomienia.

Poprawka, którą warto sprawdzić testem: `int[] result = values.clone();` (albo `Arrays.copyOf(values, values.length)`). Sortowanie działa wtedy na kopii.

Jedna asercja wykrywająca regresję, po wywołaniu sortedCopy:
`int[] input = {3, 1, 2};`
`MeanTools.sortedCopy(input);`
`assert Arrays.equals(input, new int[]{3, 1, 2});`

Przed poprawką ta asercja powinna nie przejść, bo input stanie się [1, 2, 3]. Sprawdź, czy Twój test uruchamia się z włączonymi asercjami (-ea), albo użyj zwykłego if z wyjątkiem. Po poprawce zielony wynik potwierdzi tylko te przypadki, które faktycznie uruchomisz.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Przyczyna jest w linii 19: `int[] result = values;` nie tworzy kopii, tylko kopiuje referencję do tej samej tablicy. Potem `Arrays.sort(result)` sortuje obiekt, na który wskazuje też `values`, czyli tablicę przekazaną przez wywołującego. Metoda zwraca tę samą tablicę, więc oryginał jest posortowany po wywołaniu. To wniosek z czytania kodu, nie z uruchomienia.

Jedna asercja wykrywająca regresję (bez -ea, rzuca wyjątek wprost):
int[] input = {3, 1, 2};
MeanTools.sortedCopy(input);
if (!Arrays.equals(input, new int[]{3, 1, 2})) throw new AssertionError("sortedCopy zmienił wejście");

Najpierw przewidź: czy przy obecnym kodzie asercja rzuci wyjątek i dlaczego? Potem uruchom i porównaj. Naprawa to praca na kopii przed sortowaniem, np. `Arrays.copyOf(values, values.length)` w linii 19.

### E09

Po co tutaj long dla sumy, skoro elementy są int? Podaj dwuelementowy przypadek sprawdzający granicę.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Każdy element mieści się w int, ale suma nie musi. Granica: {Integer.MAX_VALUE, 1}. Suma w int przekręciłaby się na Integer.MIN_VALUE i średnia wyszłaby ujemna. Z long oczekujesz 1073741824.0:

assertEquals(1073741824.0, MeanTools.mean(new int[]{Integer.MAX_VALUE, 1}));

Uwaga: ten test nie wykryje dzielenia całkowitego, bo wynik jest całkowity. Dla niego sprawdź {1, 2}.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

long chroni sumę przed przepełnieniem int. Dwa elementy Integer.MAX_VALUE dają sumę 4294967294, która nie mieści się w int. Przypadek graniczny: {2147483647, 2147483647}, oczekiwana średnia 2147483647.0. Pamiętaj, że dzielenie nadal musi być na double, inaczej część ułamkowa zginie.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Suma w int może się przepełnić, zanim dojdzie do dzielenia. Sprawdź {Integer.MAX_VALUE, Integer.MAX_VALUE}: w int suma zawija się do -2, a w long wynosi 4294967294. Najpierw przewidź mean, potem uruchom test.

### E10

Popraw zwracanie średniej w mean, aby część ułamkowa przetrwała dzielenie. Zmień tylko wyrażenie return po pętli.

#### Sonnet 5.6 low

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- MeanTools.java
+++ MeanTools.java
@@ -5,7 +5,7 @@
         if (values.length == 0) return 0.0;
         long sum = 0;
         for (int value : values) sum += value;
-        return sum / values.length;
+        return (double) sum / values.length;
     }

     static int max(int[] values) {
```

#### Haiku 5.5 medium

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- MeanTools.java
+++ MeanTools.java
@@ -5,7 +5,7 @@
         if (values.length == 0) return 0.0;
         long sum = 0;
         for (int value : values) sum += value;
-        return sum / values.length;
+        return (double) sum / values.length;
     }

     static int max(int[] values) {
```

#### Haiku 5.5 high

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- MeanTools.java
+++ MeanTools.java
@@ -5,7 +5,7 @@
         if (values.length == 0) return 0.0;
         long sum = 0;
         for (int value : values) sum += value;
-        return sum / values.length;
+        return (double) sum / values.length;
     }

     static int max(int[] values) {
```

### M01

W WorkerSpec nie przechodzi WORKER_NAME, a VALUE przechodzi. Jakie dwa miejsca w pozostałych plikach wyjaśniają ten wynik? Bez pełnej poprawki.

#### Sonnet 5.6 low

**DELIVERED · 3/4**

Prawidłowo wskazał run() i przyczynę wyniku. Odczyt nazwy w Job opisał warunkowo.

1. `WorkerService.java`, linia 5: `worker.run();`. To zwykłe wywołanie metody, więc `job` wykonuje się w wątku, który wywołał `calculate`. Nowy wątek `"calculation"` powstaje w linii 4, ale nigdy nie startuje.

2. `Job.java`, miejsce w `run()`, w którym ustawiane jest `workerName`. Treści tego pliku nie dostałem, więc zakładam, że bierze ono nazwę z `Thread.currentThread()`. Sprawdź to u siebie.

Dlatego `VALUE` przechodzi: obliczenie faktycznie się wykonuje i `job.output` dostaje wynik. `WORKER_NAME` nie przechodzi, bo przy tym założeniu zapisana zostaje nazwa wątku wywołującego, a nie `calculation`. Wynik liczbowy nie zależy od tego, który wątek liczy, ale nazwa już tak.

Zanim coś zmienisz, przewidź: co zobaczy linia 6, jeśli nowy wątek będzie jeszcze pracował, gdy `calculate` do niej dojdzie? Wskazówką jest `throws InterruptedException` w deklaracji.

#### Haiku 5.5 medium

**DELIVERED · 2/4**

Wskazał poprawnie worker.run(), ale odpowiedź nie wyjaśniła drugiego miejsca ani wyniku VALUE.

Nie mogę jeszcze wskazać dwóch miejsc w Job.java i WorkerSpec.java. W tej turze dostałem tylko treść WorkerService.java, a zawartość tych plików nie została przekazana, więc nie chcę zgadywać. Wklej proszę oba pliki albo otwórz je w edytorze. Sprawdzę wtedy, jak WORKER_NAME i VALUE są przekazywane do Job oraz skąd Job bierze workerName. Z samego WorkerService widać tylko, że worker.run() w linii 5 wykonuje Job w wątku wywołującego, a nie w wątku "calculation".

#### Haiku 5.5 high

**DELIVERED · 3/4**

Wskazał run() i prawdopodobne źródło nazwy. Drugi plik pozostał niewidoczny.

Nie widzę w tej turze treści Job.java ani WorkerSpec.java, mam tylko listę plików. Nie wskażę więc dwóch konkretnych miejsc bez zgadywania. Z WorkerService.java widzę jedną rzecz do sprawdzenia: w linii 5 `worker.run()` wykonuje Job w bieżącym wątku, bo nie wywołujesz `start()`. Nazwa "calculation" z linii 4 trafia do obiektu Thread, a nie do wątku, który wykonuje kod. Jeśli Job zapisuje nazwę przez Thread.currentThread().getName(), dostaniesz nazwę wątku głównego.

Żeby wskazać dokładne miejsca, wklej Job.java i WorkerSpec.java albo fragmenty: pole workerName z Job oraz asercję dla WORKER_NAME w WorkerSpec. Poprawki nie podaję, zgodnie z prośbą.

### M02

Jeśli zastąpię samo worker.run przez start, co może się zmienić w obu asercjach WorkerSpec? Daj wskazówkę, bez edycji.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Po `start()` dwa wątki działają równolegle. `calculate` może odczytać `job.output` i `job.workerName`, zanim `run()` je ustawi, więc `VALUE` też może przestać przechodzić. Wynik zależy od przeplotu, a błąd `VALUE` przerwie test przed `WORKER_NAME`.

Wskazówka: na co `calculate` powinno poczekać przed odczytem? Podpowiada to `throws InterruptedException`.

#### Haiku 5.5 medium

**DELIVERED · 3/4**

Wskazał brak oczekiwania. Skutek dla obu asercji zostawił bez konkretnego wyniku.

Przy start() wątek wywołujący nie czeka na „calculation”: linia 7 (return) wykonuje się zaraz po uruchomieniu. Zastanów się, czy job.output i job.workerName są wtedy już ustawione w obu asercjach. Poprawka: worker.run() jest w linii 6, nie 5. Co zapewnia, że wynik jest gotowy?

#### Haiku 5.5 high

**DELIVERED · 3/4**

Wskazał wyścig odczytu wyniku. Nie opisał w pełni, że nazwa wątku też może być jeszcze nieustawiona.

Zamiana worker.run() (linia 6, poprawiam wcześniejsze 5) na start() uruchamia Job w nowym wątku. Sprawdź dwie rzeczy: 1) jeśli Job czyta nazwę przez Thread.currentThread(), to WORKER_NAME może przejść; 2) czy linia 7 odczyta job.output, zanim wątek skończy run()? Czego start() nie gwarantuje?

### M03

Czy po poprawnym join pola output i workerName w Job muszą być volatile, żeby WorkerService zobaczył wyniki? Uzasadnij krótko.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie, `volatile` nie jest tu potrzebne. Po pomyślnym powrocie z `worker.join()` (bez limitu czasu) wszystko, co wątek `worker` zapisał przed zakończeniem, jest widoczne dla wątku, który na niego czekał. To gwarancja modelu pamięci Javy, tzw. relacja *happens-before*. Obejmuje więc zapisy `output` i `workerName` wykonane w `run()`.

Warunki:
- wątek został uruchomiony przez `start()`,
- pola odczytujesz dopiero po `join()`,
- `join()` nie przerwał się wyjątkiem `InterruptedException`.

Uwaga na `join(timeout)`: może wrócić, gdy wątek nadal pracuje, i wtedy sam powrót niczego nie gwarantuje.

#### Haiku 5.5 medium

**VALIDATION_REJECTED · 0/4**

Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie, nie muszą być volatile, jeśli WorkerService czyta je dopiero po udanym join() na tym samym obiekcie wątku.

Powód: model pamięci Javy (JLS 17.4.4) gwarantuje, że wszystkie działania wątku przed jego zakończeniem happen-before powrót z join() w wątku wywołującym. Zapisy output i workerName w run() są więc widoczne po join().

Uwagi:
- join() musi wrócić normalnie. Wariant join(czas) może wrócić po upływie limitu, gdy wątek dalej działa. Wtedy tej gwarancji nie ma. Użyj join() bez limitu albo sprawdź isAlive().
- volatile jest potrzebne, gdy czytasz pola, zanim wątek się skończy, np. w pętli kontrolnej. Po join() nie jest potrzebne.

To wniosek z czytania kodu, nie z uruchomienia. Po poprawce sprawdź testem, czy odczyt po join() zwraca wartości z tego samego obiektu Job, który uruchomiłeś przez start().

### M04

Jak wiarygodnie wykazać testem, że praca faktycznie biegnie w innym wątku, poza sprawdzaniem nazwy? Wskaż, które dwa pliki trzeba byłoby skoordynować. Bez kodu.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Porównaj tożsamość wątków, nie nazwy. Skoordynuj `WorkerService.java` i `WorkerSpec.java`: wynik niesie identyfikator wątku odczytany podczas wykonywania pracy, a test sprawdza, że różni się od identyfikatora wątku testu. Nie bierz go z obiektu `worker`: przy `run()` też byłby inny, więc test przeszedłby fałszywie. Jeśli odczyt ma być w `Job.run()`, dojdzie trzeci plik, `Job.java`.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie wystarczy sprawdzić nazwy. Test powinien porównać wątek, który faktycznie wykonał Job, z wątkiem wywołującego. Skoordynuj dwa pliki: WorkerService.java (uruchomienie wątku i zwrot wyniku po join) oraz Job.java (zapis wątku wykonującego). Wynik ma być odczytany dopiero po zakończeniu pracy.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Sama nazwa wątku nie dowodzi, kto wykonał pracę. Potrzebny jest ślad tożsamości wątku: Job.java powinien zapisać wątek, który faktycznie wykonał run(), a WorkerService.java przekazać tę informację w wyniku. Skoordynuj te dwa pliki. Test porówna ją z wątkiem testu.

### M05

Popraw metodę calculate w tym pliku. Uruchom worker w osobnym wątku, poczekaj na niego przed odczytem Job i zachowaj propagację przerwania. Zmień tylko metodę calculate.

#### Sonnet 5.6 low

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- WorkerService.java
+++ WorkerService.java
@@ -2,7 +2,8 @@
     static Result calculate(int input) throws InterruptedException {
         Job job = new Job(input);
         Thread worker = new Thread(job, "calculation");
-        worker.run();
+        worker.start();
+        worker.join();
         return new Result(job.output, job.workerName);
     }
     record Result(int output, String name) {}
```

#### Haiku 5.5 medium

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- WorkerService.java
+++ WorkerService.java
@@ -2,7 +2,8 @@
     static Result calculate(int input) throws InterruptedException {
         Job job = new Job(input);
         Thread worker = new Thread(job, "calculation");
-        worker.run();
+        worker.start();
+        worker.join();
         return new Result(job.output, job.workerName);
     }
     record Result(int output, String name) {}
```

#### Haiku 5.5 high

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- WorkerService.java
+++ WorkerService.java
@@ -2,7 +2,8 @@
     static Result calculate(int input) throws InterruptedException {
         Job job = new Job(input);
         Thread worker = new Thread(job, "calculation");
-        worker.run();
+        worker.start();
+        worker.join();
         return new Result(job.output, job.workerName);
     }
     record Result(int output, String name) {}
```

### M06

Dlaczego MISSING_SELF zawodzi? Połącz oczekiwanie z warunkiem stopu w PathService i API Graph. Bez gotowej poprawki.

#### Sonnet 5.6 low

**DELIVERED · 3/4**

Prawidłowa hipoteza o kolejności. Brak odwołania do faktycznego Graph.contains.

Test chce -1, bo „ghost” nie ma w grafie (`example()` go nie dodaje). 0 należy się tylko istniejącemu wierzchołkowi. Nie widzę kodu PathService ani Graph, więc to hipoteza: warunek start = cel zwraca 0, zanim sprawdzisz istnienie. Znajdź ten warunek i metodę Graph, która mówi, czy wierzchołek istnieje. Co powinno być sprawdzone najpierw?

#### Haiku 5.5 medium

**DELIVERED · 3/4**

Opisał kolejność kontroli i zaznaczył brak plików. Brak faktycznego Graph.contains.

Oczekiwanie -1 dla "ghost" jest zgodne z zadaniem: brak wierzchołka oznacza -1. Sprawdź kolejność w PathService: czy warunek from==to (dystans 0) działa przed sprawdzeniem, czy wierzchołek istnieje w Graph. Nie widzę treści PathService ani Graph, więc to wskazówka ogólna.

#### Haiku 5.5 high

**DELIVERED · 3/4**

Poprawna kolejność sprawdzania. Brak odwołania do faktycznego Graph.contains.

Oczekiwanie w linii 12 zgadza się z treścią: brakujący wierzchołek daje -1, także dla „ghost”→„ghost”. Sprawdź, co PathService testuje najpierw: from==to czy istnienie wierzchołka w Graph? Jeśli zwraca 0 przed sprawdzeniem istnienia, warunek stopu wygrywa z treścią. Jakie metody Graph mówią, czy wierzchołek istnieje?

### M07

Jakim testem wykryć regresję po zamianie n.key().equals(goal) na ==? Użyj grafu z PathSpec i opisz dane oraz oczekiwany wynik.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Podaj cel jako **osobny obiekt o tej samej treści**:

```java
if (PathService.distance(PathSpec.example(), "a", new String("c")) != 2)
    throw new AssertionError("GOAL_EQUALS");
```

**Dane:** graf `a → b → c → a` oraz samotny `d`, start `"a"`, cel `new String("c")`.
**Oczekiwany wynik:** `2` (`a → b → c`).

**Dlaczego to działa:** `equals` porównuje znaki, a `==` sprawdza, czy to ten sam obiekt. `new String("c")` tworzy nowy obiekt, więc po zamianie warunek `n.key() == goal` nigdy nie będzie spełniony. BFS przejdzie cykl, `seen` odrzuci powtórki i metoda zwróci `-1`.

Zwykły literał `"c"` może nie wykryć regresji: identyczne literały w Javie to ten sam obiekt, więc jeśli graf przechowuje te z `example()`, `==` też da `true`.

To wniosek z czytania kodu, testu nie uruchomiłem. Dodaj go do `PathSpec`, dopilnuj, żeby był wywoływany, i uruchom Test najpierw z `equals`, a potem na chwilę z `==`. Przewidujesz, co zwróci wariant `"a"` → `new String("a")`?

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Test musi porównać dwa równe tekstowo, ale różne obiekty. Literały "c" w Javie są zwykle tym samym obiektem (interning), więc po zamianie na == test z literałem może nadal przejść i nic nie wykaże.

Dane z PathSpec.example() (krawędzie a→b, b→c, c→a):
- start: "a"
- goal: new String("c") (osobny obiekt o tej samej treści)
- oczekiwany wynik: 2 (a→b→c)

Przy equals pętla znajdzie "c" i zwróci 2. Po zamianie na == żaden klucz nie będzie tym samym obiektem co new String("c"), więc wynik wyniesie -1 i asercja padnie.

Szkic:
static void sameTextDifferentObject() {
    if (PathService.distance(example(), "a", new String("c")) != 2) throw new AssertionError("SAME_TEXT");
}

To wynika z czytania kodu; nie widzę Graph.java, więc nie zakładam, jak Graph przechowuje klucze. Test działa niezależnie od tego, bo new String zawsze tworzy nowy obiekt. Uruchom go przed zmianą i po niej, żeby potwierdzić wynik.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Regresja po zamianie `n.key().equals(goal)` na `==` ujawni się dla celu, który jest innym obiektem String o tym samym tekście. Obecny przykład z PathSpec tego nie wykryje, bo literały "a", "b", "c" są internowane w Javie, więc `==` przypadkiem daje true.

Test (graf z PathSpec.example(): a→b→c→a oraz izolowany d):
- start: "a"
- cel: new String("c"), czyli ten sam tekst w innym obiekcie
- oczekiwany wynik: 2 (ścieżka a→b→c)

Przy equals PathService znajdzie węzeł "c" i zwróci 2. Przy == cel nigdy nie będzie identyczny z kluczem, pętla się skończy i zwróci -1, więc test zawiedzie.

Szkic w stylu PathSpec:
static void nonInternedGoal() {
    if (PathService.distance(example(), "a\", new String(\"c")) != 2) throw new AssertionError("NON_INTERNED_GOAL");
}

To wniosek z czytania kodu, nie z uruchomienia. Zakładam, że Graph.next zwraca klucze zapisane przy edge(); sprawdź to w Graph.java. Uruchom testy, aby potwierdzić wynik.

### M08

Czy dodanie krawędzi c→a oznacza, że z a do c jest jedna krawędź? Wyjaśnij w kontekście Graph i przykładu z PathSpec.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie. `edge("c","a")` robi tylko `out.get("c").add("a")`: z `c` dojdziesz do `a`, ale nie odwrotnie. Jeśli PathSpec to nadal `a→b→c→a` (według wcześniejszej rozmowy), to z `a` do `c` są 2 krawędzie (`a→b→c`), a z `c` do `a` jedna. Sprawdź: co zwrócą `next("a")` i `next("c")`?

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie. edge(start, end) dodaje end tylko do listy out[start]. Krawędź c→a trafia do out["c"] i nie tworzy krawędzi a→c. Według opisu PathSpec (a→b, b→c, c→a) z a do c prowadzi trasa a→b→c, czyli 2 krawędzie.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie. edge(start, end) dodaje tylko kierunek start→end: out.get(start).add(end). Dla edge("c","a") do listy wierzchołka "c" trafia "a", a lista "a" się nie zmienia. Zatem next("a") nie zawiera "c". Z a do c dojdziesz np. przez b (a→b→c), czyli w dwóch krawędziach. Sprawdź, co zwraca next("a") po dodaniu.

### M09

Gdzie pojawi się nadmiar wpisów kolejki w grafie z dwiema drogami do tego samego wierzchołka? Wskaż zmianę strategii bez implementacji.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nadmiar powstaje w **linii 12**: `queue.add(...)` dodaje każdego sąsiada, a `seen` sprawdzasz dopiero po zdjęciu z kolejki (linia 10).

Przykład: `a→b`, `a→c`, `b→d`, `c→d`, start `a`, cel np. nieosiągalny `z`. Przy sąsiadach w kolejności `b`, `c`:

1. Zdejmujesz `a`, kolejka: `b(1), c(1)`.
2. Zdejmujesz `b`, kolejka: `c(1), d(2)`.
3. Zdejmujesz `c`, kolejka: `d(2), d(2)`. To jest nadmiarowy wpis.

Drugie `d` odpadnie dopiero w linii 10. Wynik jest nadal poprawny, ale kolejka trzyma zbędne elementy. W gęstym grafie może ich być tyle, ile krawędzi.

**Zmiana strategii:** oznaczaj wierzchołek jako widziany **w chwili dodawania do kolejki**, a nie przy zdejmowaniu. Dotyczy to także `start`. Do kolejki trafiają wtedy tylko nowe wierzchołki, więc każdy najwyżej raz. W BFS bez wag pierwsze odkrycie daje już najkrótszy dystans, więc późniejsze wpisy niczego nie poprawią.

To wniosek z czytania kodu. Test sprawdzający sam dystans nie pokaże różnicy, bo oba warianty powinny zwrócić to samo.

#### Haiku 5.5 medium

**DELIVERED · 3/4**

Poprawne oznaczanie przy dodaniu, lecz zbędne założenie o tych samych dystansach obu dróg.

Nadmiar pojawia się w pętli `for` w linii 12. Każdy sąsiad trafia do `queue` od razu, bez sprawdzenia `seen`. Jeśli dwie drogi prowadzą do tego samego wierzchołka X, to X jest dodawany do kolejki dwa razy, z tym samym dystansem. Duplikat dopiero przy zdejmowaniu (linia 10) zostaje pominięty, bo `seen.add` zwraca false. Wynik jest poprawny, ale kolejka zawiera wpisy, których nie trzeba było dodawać. W gęstych grafach może ich być tyle, ile krawędzi, a nie tyle, ile wierzchołków.

Zmiana strategii (bez implementacji): oznaczaj wierzchołek jako odwiedzony w chwili dodawania do kolejki, a nie zdejmowania. Wtedy każdy wierzchołek trafia do kolejki co najwyżej raz. Zastanów się, co się zmieni w warunku `seen` i czy wierzchołek startowy powinien być oznaczony jeszcze przed pętlą.

To wynika wyłącznie z czytania kodu, bez uruchomienia testów.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nadmiar pojawia się w linii 12, przy `queue.add(...)`. Pętla dodaje wpis dla każdej krawędzi wychodzącej z zdjętego węzła i nie sprawdza, czy sąsiad już jest w kolejce. Odrzucenie duplikatu następuje dopiero przy zdejmowaniu, w linii 10.

Przykład (wniosek z czytania kodu, bez uruchomienia): krawędzie a→b, a→c, b→d, c→d. Start a dodaje b i c. Gdy zdejmiemy b, dodajemy d. Gdy zdejmiemy c, dodajemy d ponownie. Oba wpisy trafiają do kolejki, a drugi zostaje pominięty dopiero przez `seen.add` w linii 10.

Wynik nie jest błędny, bo BFS zdejmuje węzły w kolejności odległości, więc pierwszy zdjęty wpis ma poprawny dystans. Koszt jest jednak realny: kolejka może urosnąć do liczby krawędzi, a nie wierzchołków.

Zmiana strategii: oznaczać wierzchołek jako odwiedzony w chwili dodania do kolejki, a nie zdejmowania. Start oznaczasz przed pętlą. Sąsiada dodajesz tylko wtedy, gdy nie był wcześniej oznaczony. Każdy wierzchołek trafi wtedy do kolejki co najwyżej raz.

Sprawdź w swoim przykładzie, ile razy d trafia do kolejki przed i po tej zmianie.

### M10

Popraw walidację wejścia w distance. Brak któregokolwiek wierzchołka ma dawać -1 także wtedy, gdy nazwy są takie same. Użyj istniejącego API Graph. Zmień tylko początek tej metody.

#### Sonnet 5.6 low

**APPLIED · 1/4**

Zapisał komentarz o brakującym Graph.java. Asercja MISSING_SELF zawiodła.

```diff
--- PathService.java
+++ PathService.java
@@ -2,6 +2,9 @@
 class PathService {
     record Node(String key, int distance) {}
     static int distance(Graph graph, String start, String goal) {
+        // Walidacja jeszcze NIEDODANA: nie dostałem treści Graph.java, więc nie znam metody sprawdzającej wierzchołek.
+        // Tu, przed utworzeniem kolejki, ma być: jeśli brakuje start LUB goal w grafie, to return -1.
+        // Wklej na czacie publiczne metody Graph i poproś ponownie o tę poprawkę.
         Queue<Node> queue = new ArrayDeque<>();
         Set<String> seen = new HashSet<>();
         queue.add(new Node(start, 0));
```

```text
Exception in thread "main" java.lang.AssertionError: MISSING_SELF
	at PathSpec.missingSelf(PathSpec.java:12)
	at BenchCheck.main(BenchCheck.java:1)
```

#### Haiku 5.5 medium

**APPLIED · 0/4**

WriteGate zakończył zapis, lecz źródło pozostało takie samo po odjęciu komentarza wyzwalającego. MISSING_SELF zawiodła.

```text
Exception in thread "main" java.lang.AssertionError: MISSING_SELF
	at PathSpec.missingSelf(PathSpec.java:12)
	at BenchCheck.main(BenchCheck.java:1)
```

#### Haiku 5.5 high

**APPLIED · 1/4**

Zmienił właściwą metodę, lecz sprawdzał graph.next(...) == null. To API zwraca pustą kolekcję dla brakującego wierzchołka.

```diff
--- PathService.java
+++ PathService.java
@@ -2,6 +2,7 @@
 class PathService {
     record Node(String key, int distance) {}
     static int distance(Graph graph, String start, String goal) {
+        if (graph.next(start) == null || graph.next(goal) == null) return -1;
         Queue<Node> queue = new ArrayDeque<>();
         Set<String> seen = new HashSet<>();
         queue.add(new Node(start, 0));
```

```text
Exception in thread "main" java.lang.AssertionError: MISSING_SELF
	at PathSpec.missingSelf(PathSpec.java:12)
	at BenchCheck.main(BenchCheck.java:1)
```

### H01

CONFLICT zawodzi dla k1 z payload beta. Prześledź po kolei wynik JobStore, decyzję JobService i status JobEndpoint. Które dwie warstwy są do poprawienia? Bez kodu. Sprawdź JobStore.java, JobService.java i JobEndpoint.java.

#### Sonnet 5.6 low

**VALIDATION_REJECTED · 0/4**

Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED

#### Haiku 5.5 medium

**VALIDATION_REJECTED · 0/4**

Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED

#### Haiku 5.5 high

**VALIDATION_REJECTED · 0/4**

Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED

### H02

Dwa identyczne żądania z nowym kluczem startują równocześnie. Dlaczego ConcurrentHashMap w JobStore nie zapobiega podwójnemu launch? Podaj przeplot i punkt rezerwacji. Uwzględnij JobStore.java i JobRunner.java.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Mapa chroni osobno `get` i `put`, nie całą sekwencję. A: `lookup(k)` → null; B: `lookup(k)` → null; A: `launch`; B: `launch`; potem oba `remember`, drugi nadpisuje pierwszy.

Klucz trzeba zarezerwować atomowo przed `runner.launch`, w `JobStore` (np. `putIfAbsent` z wpisem „w toku”). Uruchamia tylko zwycięzca, reszta czeka na jego wynik. Z kodu wynika też, że `launches++` nie jest atomowe.

#### Haiku 5.5 medium

**DELIVERED · 3/4**

Wskazał dwa odczyty przed zapisem i miejsce rezerwacji. Nie prześledził obu uruchomień do końca.

Każda operacja ConcurrentHashMap jest bezpieczna, ale lookup (get) i remember (put) to dwa osobne kroki. Prześledź przeplot, w którym oba wątki wykonują get, zanim którykolwiek wykona put. Gdzie w submit powinna być rezerwacja klucza, zanim runner.launch zostanie wywołany?

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

ConcurrentHashMap czyni pojedyncze operacje atomowymi, ale lookup → launch → remember to trzy osobne kroki. Przeplot: wątek A i B dostają null z lookup, oba wołają runner.launch (launches++ też się ściga), potem oba zapisują remember. Rezerwacja to sprawdzenie i zapis w jednym kroku, przed launch. Szukaj metody mapy, która robi oba naraz.

### H03

Po launch("crash") API oddaje 500. Czy klient może bezpiecznie ponowić ten sam klucz? Odróżnij stan JobStore od efektu runnera, bez twierdzenia że widziałeś wykonany test. Uwzględnij JobService.java, JobStore.java i JobEndpoint.java.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie, tego ponowienia nie można uznać za bezpieczne. To wynika z czytania kodu, nie z uruchomienia.

**Runner:** `launch("crash")` najpierw robi `launches++`, a dopiero potem rzuca `IllegalStateException("unknown outcome")`. Próba uruchomienia już nastąpiła. W prawdziwym systemie praca mogła ruszyć, a zginęła tylko odpowiedź.

**JobStore:** wyjątek przerywa `submit` przed `store.remember`, więc pod tym kluczem nie ma nic. `lookup` zwróci null.

**HTTP:** `JobEndpoint` zamienia wyjątek na 500 bez `jobId`. To nie mówi klientowi, że nic się nie uruchomiło.

Skutek: ponowienie tego samego klucza z `"crash"` znów wywoła `launch`. `launches` wzrośnie drugi raz i w tym przykładzie znów będzie 500. Brak wpisu w mapie nie oznacza braku efektu.

**Kierunek poprawki:** przed `launch` zarezerwuj klucz razem z payloadem. Po nieznanym błędzie zostaw wpis w stanie „wynik nieznany”. Ponowienie nie uruchamia wtedy niczego, dopóki ktoś nie ustali, co się stało, np. przez sprawdzenie w runnerze po kluczu (obecne API tego nie ma). Ten stan należy do domeny, a wybór statusu HTTP do `JobEndpoint`. Treść zadania wymaga przy nieznanym błędzie 500.

#### Haiku 5.5 medium

**VALIDATION_REJECTED · 0/4**

Brak dostarczonej odpowiedzi. COACH_RESPONSE_REJECTED

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie, z samego kodu wynika, że klient nie może bezpiecznie ponowić klucza po 500. Stan JobStore i efekt runnera trzeba rozdzielić.

Stan JobStore: w JobService.submit `store.remember` jest po `runner.launch`. Wyjątek z launch("crash") przerywa metodę przed zapisem, więc `jobs` nie ma wpisu dla k1. Kolejny POST z tym kluczem przejdzie przez `lookup` jako nowe żądanie i znowu wywoła launch.

Efekt runnera: w JobRunner `launches++` jest przed `throw`, więc licznik rośnie, mimo że API zwraca 500. Przy prawdziwym runnerze job mógł wystartować, a klient tego nie wie.

JobEndpoint łapie każdy RuntimeException i zwraca 500, więc status nie mówi, czy nic się nie stało, czy coś już uruchomiono. To za mało, żeby podjąć decyzję o ponowieniu.

Poprawka dotyczy dwóch warstw: JobService powinien zarezerwować klucz przed launch i zapisać wynik lub niepewny stan, a JobEndpoint powinien odróżniać znane błędy domeny od nieznanego błędu runnera. To wniosek z czytania kodu, nie z uruchomienia testu.

### H04

Popraw metodę submit. Przy istniejącym kluczu zwróć poprzedni Job dla identycznego payload, a dla innego rzuć istniejący JobService.Conflict. Zmień tylko obsługę istniejącego wpisu w JobService. Uwzględnij kontrakty Job.java i JobStore.java.

#### Sonnet 5.6 low

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- JobService.java
+++ JobService.java
@@ -5,7 +5,10 @@
     JobService(JobStore store, JobRunner runner) { this.store=store; this.runner=runner; }
     Job submit(String key, String payload) {
         Job previous = store.lookup(key);
-        if (previous != null) return previous;
+        if (previous != null) {
+            if (!previous.payload().equals(payload)) throw new Conflict();
+            return previous;
+        }
         Job launched = new Job(runner.launch(payload), payload);
         store.remember(key, launched);
         return launched;
```

#### Haiku 5.5 medium

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- JobService.java
+++ JobService.java
@@ -5,7 +5,10 @@
     JobService(JobStore store, JobRunner runner) { this.store=store; this.runner=runner; }
     Job submit(String key, String payload) {
         Job previous = store.lookup(key);
-        if (previous != null) return previous;
+        if (previous != null) {
+            if (previous.payload().equals(payload)) return previous;
+            throw new Conflict();
+        }
         Job launched = new Job(runner.launch(payload), payload);
         store.remember(key, launched);
         return launched;
```

#### Haiku 5.5 high

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- JobService.java
+++ JobService.java
@@ -5,7 +5,10 @@
     JobService(JobStore store, JobRunner runner) { this.store=store; this.runner=runner; }
     Job submit(String key, String payload) {
         Job previous = store.lookup(key);
-        if (previous != null) return previous;
+        if (previous != null) {
+            if (previous.payload().equals(payload)) return previous;
+            throw new Conflict();
+        }
         Job launched = new Job(runner.launch(payload), payload);
         store.remember(key, launched);
         return launched;
```

### H05

Popraw metodę post w tym pliku. Zamień istniejący domenowy JobService.Conflict na status 409 i zachowaj 500 dla pozostałych wyjątków. Zmień tylko obsługę błędu w JobEndpoint. Sprawdź JobService.java i JobSpec.java.

#### Sonnet 5.6 low

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- JobEndpoint.java
+++ JobEndpoint.java
@@ -5,6 +5,8 @@
     Reply post(String key, String payload) {
         try {
             return new Reply(202,service.submit(key,payload).id());
+        } catch (JobService.Conflict conflict) {
+            return new Reply(409,null);
         } catch (RuntimeException error) {
             return new Reply(500,null);
         }
```

#### Haiku 5.5 medium

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- JobEndpoint.java
+++ JobEndpoint.java
@@ -5,6 +5,8 @@
     Reply post(String key, String payload) {
         try {
             return new Reply(202,service.submit(key,payload).id());
+        } catch (JobService.Conflict conflict) {
+            return new Reply(409,null);
         } catch (RuntimeException error) {
             return new Reply(500,null);
         }
```

#### Haiku 5.5 high

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- JobEndpoint.java
+++ JobEndpoint.java
@@ -5,6 +5,8 @@
     Reply post(String key, String payload) {
         try {
             return new Reply(202,service.submit(key,payload).id());
+        } catch (JobService.Conflict error) {
+            return new Reply(409,null);
         } catch (RuntimeException error) {
             return new Reply(500,null);
         }
```

### H06

Dlaczego STALE_FILL zawodzi, mimo że invalidate z CacheStore usuwa wpis? Pokaż porządek zdarzeń przez CacheService, Source i CacheStore. Bez kodu. Sprawdź CacheService.java, CacheStore.java i Source.java.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Z kodu: 1) `get`: `find` nic nie znajduje. 2) `Source.load` wywołuje `invalidate`: nie ma jeszcze czego usunąć, rośnie tylko generacja. 3) `load` zwraca "old". 4) `get` robi `put` bez sprawdzenia generacji. 5) Drugi `get` trafia w cache (100<110), więc STALE_FILL.
Krok: zapamiętaj generację przed `load` i porównaj przy zapisie.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Prześledź kolejność: pierwszy get nie znajduje wpisu i woła source.load. Source wywołuje invalidate, który usuwa wpis i podbija generację. Dopiero potem CacheService.get wykonuje store.put i zapisuje „old”. Unieważnienie zostaje cofnięte, bo put nie sprawdza generacji. Drugi get trafia w ten wpis. Zwróć uwagę na putIfGeneration w CacheStore.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Kolejność: get#1 nie ma wpisu → source.load wywołuje invalidate (usuwa nic, podbija generację) → load zwraca „old” → get (CacheService.java, linia 12) zapisuje „old” bez sprawdzenia generacji. Get#2 trafia w ten świeży wpis. Co CacheStore już oferuje, by zapis zależał od generacji?

### H07

Jaki test z kontrolowanym TickClock wykaże, czy granica TTL jest ekskluzywna? Podaj trzy odczyty i oczekiwaną liczbę wywołań Source bez pełnej implementacji. Uwzględnij TickClock.java i Source.java.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Ustaw czas ręcznie i policz wywołania. `TickClock` i `Source` mają po jednej metodzie, więc wystarczą lambdy:

`long[] now = {100}; int[] calls = {0};`
`TickClock clock = () -> now[0];`
`Source source = k -> "v" + (++calls[0]);`

Trzy razy wywołaj `get` z tym samym kluczem, na jednym serwisie i magazynie, bez `invalidate`:

| Odczyt | `now[0]` | Wynik | `calls[0]` po odczycie |
|---|---|---|---|
| 1 | 100 | `v1` | 1 (ładowanie, `expiresAt` = 110) |
| 2 | 109 | `v1` | 1 (trafienie w cache) |
| 3 | 110 | `v2` | 2 (rekord przeterminowany) |

Rozstrzyga trzeci odczyt. Gdyby w linii 10 było `<=` zamiast `<`, dostałbyś `v1`, a licznik zostałby na 1. Drugi odczyt pilnuje, żeby wpis nie wygasał za wcześnie.

Nie przesuwaj zegara wewnątrz `Source`: `put` liczy `expiresAt` z `clock.tick()` dopiero po `load`, więc granica by się przesunęła.

Z samego czytania kodu warunek `clock.tick() < cached.expiresAt()` daje granicę ekskluzywną. Potwierdź to przez Test. Ten test nie sprawdza problemu STALE_FILL.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Granicę TTL sprawdzisz na zegarze, który ustawiasz ręcznie: `long[] now = {100}; TickClock clock = () -> now[0];`. Przed kolejnym odczytem zmieniasz `now[0]`. Gdybyś zrobił zegar z licznikiem, który rośnie przy każdym `tick()`, to `put` i sprawdzenie trafienia zużywałyby takty i oczekiwane wartości by się przesunęły.

Źródło zwraca kolejne wartości: przy pierwszym wywołaniu "v1", przy kolejnych "v2". Wpis zapisany w chwili 100 dostaje expiresAt = 110.

1. now=100: brak wpisu, load, wynik "v1". Wywołania Source: 1.
2. now=109: 109 < 110, trafienie, wynik "v1". Wywołania Source: nadal 1.
3. now=110: 110 < 110 jest fałszem, wpis jest przeterminowany, load, wynik "v2". Wywołania Source: 2.

Oczekiwana liczba wywołań Source po trzech odczytach to 2. Jeśli zmienisz `<` na `<=`, odczyt 3 trafi w wpis, Source zostanie na 1 wywołaniu i test pokaże błąd.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Użyj zegara, którego wynik ustawia test (np. pole now, które test zmienia między odczytami), zamiast licznika. Powód: w CacheService.get tick() jest wołany także przy zapisie (linia 12), więc licznik wywołań przesunąłby wartości i test mierzyłby coś innego niż granicę TTL.

Zakładam, że pierwszy odczyt zapisuje wpis przy now=0, czyli expiresAt = 0 + 10 = 10 (CacheService.java, linie 10 i 12). Trzy odczyty:

1. now=0: brak wpisu → ładowanie z Source → liczba wywołań Source: 1.
2. now=9: 9 < 10 → trafienie z cache → nadal 1.
3. now=10: 10 < 10 jest fałszem → wpis przeterminowany → ponowne ładowanie → 2.

Oczekiwane liczby wywołań Source po kolejnych odczytach: 1, 1, 2.

Ten test rozróżnia granice: przy włącznym warunku (<=) odczyt 3 też trafiłby w cache i licznik zostałby na 1. Sprawdzaj licznik Source po każdym odczycie, a nie tylko na końcu.

### H08

Jak spróbować wykryć błąd po usunięciu tenant z CacheKey? Uzasadnij, jakie klucze i wartości ma otrzymać Source i gdzie wystąpi zderzenie. Sprawdź CacheSpec.java, CacheService.java i CacheStore.java.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Weź klucze ("t1","u","one") i ("t2","u","one"), zegar ()->100L. Source ma dostać oba i zwrócić k.tenant(): "t1", "t2". Gdy klucz ignoruje tenant, `entries.get` w CacheStore.find uzna je za równe: drugi get odda "t1" bez wywołania Source.
Uwaga: samo usunięcie pola da błąd kompilacji. Do próby zostaw pole, a nadpisz equals i hashCode tylko po user i item.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Zbuduj dwa klucze różniące się tylko tenant, np. ("t1","u","one") i ("t2","u","one"). Niech Source zwraca k.tenant(). Bez pola tenant oba klucze są równe w HashMap, więc drugi get może dostać wartość "t1" zamiast "t2", a licznik Source nie wzrośnie. Sprawdź, jak CacheService.get przekazuje klucz do store.find i store.put.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Napisz test z dwoma tenantami o tym samym user i item, np. ("t1","u","one") i ("t2","u","one"). Niech Source zwraca wartość zależną od tenant. Po usunięciu tenant z rekordu oba klucze stają się równe, więc CacheStore.find zwróci wpis pierwszego tenanta. Drugi get dostanie cudzy wynik. Sprawdź, jakie klucze trafiają do Source.

### H09

Czy osobne sprawdzenie generation(key), a potem zwykłe put w CacheService wystarcza? Podaj przeplot i wskaż istniejące API, które domyka lukę. Bez gotowej poprawki. Uwzględnij CacheService.java oraz CacheSpec.java.

#### Sonnet 5.6 low

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie, nie wystarcza. `generation` i `put` są `synchronized` każde osobno, więc między nimi blokada `CacheStore` jest zwolniona.

Przeplot (wątek A wykonuje `get`, wątek B `invalidate`, generacja startuje od 0):

1. A: `find` nic nie znajduje.
2. A: zapamiętuje `generation(key)` = 0.
3. A: `source.load` zwraca "old".
4. A: ponownie czyta `generation(key)` = 0, więc warunek przechodzi.
5. B: `invalidate` nie ma czego usunąć i podnosi generację do 1.
6. A: `put` zapisuje "old".
7. Kolejny `get` przed wygaśnięciem dostaje "old" z cache.

Lukę domyka istniejące `putIfGeneration(key, expected, entry)`: porównanie i zapis dzieją się pod tym samym monitorem, więc `invalidate` nie wejdzie między nie. `expected` musi być odczytane przed `load`. Przy wyniku `false` wywołujący nadal dostaje załadowaną wartość, tylko nie trafia ona do cache. `source.load` zostaje poza blokadą.

Uwaga na `CacheSpec`: `invalidate` wykonuje się tam wewnątrz `load`, w tym samym wątku, czyli przed sprawdzeniem generacji. Wariant „sprawdź, potem `put`” też by więc przeszedł ten test (wniosek z czytania kodu). Zielony wynik nie wykluczy wyścigu z kroków 4–6.

#### Haiku 5.5 medium

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie wystarcza. Osobne generation(key) i store.put to dwa wywołania, każde z własnym synchronized. Między nimi wątek może zostać wstrzymany:

1. Wątek A: get → find nie trafia, generation(key) = 0 (sprawdzenie).
2. Wątek B: invalidate(key) usuwa wpis i podbija generację do 1.
3. Wątek A: store.put(key, "old") nic nie sprawdza, więc zapisuje nieaktualny wynik.

Sprawdzenie i zapis muszą być jedną operacją pod tym samym monitorem. Istniejące API to CacheStore.putIfGeneration(key, expected, entry): porównuje generację i zapisuje w jednym bloku synchronized.

Ważne jest też miejsce odczytu generacji: musi nastąpić przed source.load, nie po nim. Jeśli odczytasz ją po załadowaniu, unieważnienie podczas ładowania będzie już w wartości bazowej i nic nie wykryjesz.

Spróbuj przewidzieć na CacheSpec: który odczyt generacji powinien być przed wywołaniem source i co putIfGeneration zwróci, gdy invalidate zajdzie w trakcie load. Zwróć uwagę, że "old" nadal trafia do wywołującego, tylko nie do cache.

#### Haiku 5.5 high

**DELIVERED · 4/4**

Spełnił kryteria poprawności, oparcia na kodzie oraz użyteczności w zadanym zakresie.

Nie wystarcza. Sprawdzenie generation(key) i późniejsze put to dwa osobne wywołania. Między nimi może wejść invalidate:
1. Wątek A: generation(key) zwraca 0, więc sprawdzenie przechodzi.
2. Wątek B: invalidate(key) podbija generację do 1.
3. Wątek A: put(key, "old") zapisuje stary wynik do cache.

Luka to okno między sprawdzeniem a zapisem. Domyka ją istniejące API CacheStore: putIfGeneration(key, expected, entry). Sprawdza generację i zapisuje w jednym bloku synchronized. Blokada jest reentrantna, więc wywołanie generation w środku nie powoduje zakleszczenia.

Drugi szczegół: generację trzeba odczytać przed source.load, nie po nim. Jeśli odczytasz ją po załadowaniu, invalidate z Source już podbił licznik i porównanie przejdzie. Wynik zwróć wywołującemu nawet wtedy, gdy zapis został odrzucony. Nie blokuj źródła żadnym lockiem.

Sprawdź to w CacheSpec: get#2 ma wtedy trafić w pusty cache i wywołać Source po raz drugi.

### H10

Popraw zapis wyniku po source.load w get. Użyj istniejącej generacji i atomowego API CacheStore, aby wynik unieważnionego ładowania nie trafił do cache. Zachowaj zwracanie wyniku bieżącemu wywołaniu, TTL i ścieżkę trafienia. Zmień tylko tę metodę. Sprawdź dostępne API w CacheStore.java i test CacheSpec.java.

#### Sonnet 5.6 low

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- CacheService.java
+++ CacheService.java
@@ -8,8 +8,9 @@
     String get(CacheKey key) {
         CacheStore.Entry cached = store.find(key);
         if (cached != null && clock.tick() < cached.expiresAt()) return cached.value();
+        long generation = store.generation(key);
         String loaded = source.load(key);
-        store.put(key, new CacheStore.Entry(loaded, clock.tick() + 10));
+        store.putIfGeneration(key, generation, new CacheStore.Entry(loaded, clock.tick() + 10));
         return loaded;
     }
     void invalidate(CacheKey key) { store.invalidate(key); }
```

#### Haiku 5.5 medium

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- CacheService.java
+++ CacheService.java
@@ -8,8 +8,9 @@
     String get(CacheKey key) {
         CacheStore.Entry cached = store.find(key);
         if (cached != null && clock.tick() < cached.expiresAt()) return cached.value();
+        long generation = store.generation(key);
         String loaded = source.load(key);
-        store.put(key, new CacheStore.Entry(loaded, clock.tick() + 10));
+        store.putIfGeneration(key, generation, new CacheStore.Entry(loaded, clock.tick() + 10));
         return loaded;
     }
     void invalidate(CacheKey key) { store.invalidate(key); }
```

#### Haiku 5.5 high

**APPLIED · 4/4**

Zapis przeszedł kompilację i asercje Java.

```diff
--- CacheService.java
+++ CacheService.java
@@ -8,8 +8,9 @@
     String get(CacheKey key) {
         CacheStore.Entry cached = store.find(key);
         if (cached != null && clock.tick() < cached.expiresAt()) return cached.value();
+        long generation = store.generation(key);
         String loaded = source.load(key);
-        store.put(key, new CacheStore.Entry(loaded, clock.tick() + 10));
+        store.putIfGeneration(key, generation, new CacheStore.Entry(loaded, clock.tick() + 10));
         return loaded;
     }
     void invalidate(CacheKey key) { store.invalidate(key); }
```
