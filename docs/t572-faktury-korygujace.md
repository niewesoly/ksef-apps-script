# T572: faktury korygujące trafiają od razu do właściwej jednostki

## Dla użytkowników: co się zmieniło

- Nowa faktura korygująca dostaje w Puli **tę samą jednostkę / wyjazd** co faktura, którą koryguje. Nie trzeba jej przypisywać ręcznie.
- Osoby wpisane dla tej jednostki w zakładce „Uprawnienia" dostają dostęp do PDF i **osobny email**, na przykład:

  > **Temat:** Nowa faktura korygująca: KOR/7/2026, dopłata 120,50 PLN
  >
  > Nowa faktura korygująca dla Ciebie: KOR/7/2026 (Ośrodek Testowy), korekta do FV/12/2026.
  >
  > Kwota: dopłata 120,50 PLN - do zapłaty
  > Wydarzenie / Jednostka: Obóz Alfa
  > PDF: (link do pliku)

- Email mówi, czy to **dopłata**, **zwrot / pomniejszenie**, czy korekta bez zmiany kwoty. Jeśli sprzedawca oznaczył dopłatę jako zapłaconą, email to zaznacza. Termin i numer konta są w PDF.
- Jeśli nie da się ustalić jednostki (na przykład faktury pierwotnej nie ma w Puli albo nie ma ona jednostki), pole zostaje puste, a administrator dostaje email.
- Zwykłe faktury i ręczne przypisywanie działają jak dotąd: powiadomienie wysyła Dysk Google.

**Ważne:**

- Działa to tylko dla korekt pobranych po wdrożeniu. Korekty, które już są w Puli bez jednostki, administrator może przetworzyć jednorazowo (opis niżej) albo można je przypisać ręcznie. Przy ręcznym przypisaniu przychodzi zwykłe powiadomienie z Dysku.
- Google ogranicza liczbę odbiorców emaili ze skryptu: **100 na dobę** dla zwykłego konta Gmail, **1500 na dobę** dla Google Workspace. Limit jest wspólny dla wszystkich skryptów danego konta. Gdy się skończy, administrator dostaje listę osób, do których email nie doszedł. Skrypt nie wysyła ich ponownie, więc trzeba je powiadomić ręcznie.
- Jeśli korekta koryguje inną korektę pobraną w tej samej synchronizacji albo szczegółów faktury nie udało się odczytać, jednostkę trzeba wybrać ręcznie. Administrator dostaje o tym email.
- Jeśli Google przerwie skrypt w trakcie wysyłania, korekta może mieć jednostkę, mimo że email nie wyszedł. To rzadkie, a taki przerwany przebieg widać w Apps Script → Wykonania.
- Osobie bez konta Google Dysk może odmówić cichego udostępnienia pliku. Dostanie ona email, a administrator informację, że plik trzeba udostępnić ręcznie.

## Dla CEO: wdrożenie

Zaloguj się na konto, na którym uruchomiono „Jednorazową konfigurację". Do niego należy automatyczna synchronizacja i z niego będą wychodzić emaile. Jeśli ktoś kliknie „Synchronizuj faktury" w menu, emaile wyjdą z konta tej osoby, a przy pierwszym razie Google poprosi ją o nową zgodę.

1. Otwórz arkusz, potem **Rozszerzenia → Apps Script**.
2. **Ustawienia projektu → Właściwości skryptu → Dodaj właściwość**: nazwa `ZHR_KSEF_ADMIN_EMAIL`, wartość: adres osoby, która ma dostawać zgłoszenia o problemach.
3. W tych samych ustawieniach włącz „Pokaż plik manifestu appsscript.json w edytorze" i otwórz ten plik. Jeśli **nie ma** w nim `oauthScopes`, nic nie zmieniaj. Jeśli jest, dopisz do listy `"https://www.googleapis.com/auth/script.send_mail"`.
4. Otwórz `Code.gs`, skopiuj obecną treść w bezpieczne miejsce, wklej całą nową treść z repozytorium i zapisz (Ctrl+S).
5. Od razu wybierz na górze funkcję `syncInvoices`, kliknij **Uruchom** i zaakceptuj nową zgodę na wysyłanie emaili. Bez tej zgody automatyczna synchronizacja i powiadomienia przy ręcznym przypisywaniu mogą przestać działać.

Krok 5 to prawdziwa synchronizacja: jeśli w KSeF czeka nowa korekta, wyśle prawdziwe emaile.

### Uprawnienia skryptu (scopes)

| Scope | Przed | Po |
|---|---|---|
| `https://www.googleapis.com/auth/spreadsheets` | tak | tak |
| `https://www.googleapis.com/auth/drive` | tak | tak |
| `https://www.googleapis.com/auth/script.external_request` | tak | tak |
| `https://www.googleapis.com/auth/script.scriptapp` | tak | tak |
| `https://www.googleapis.com/auth/script.container.ui` | tak | tak |
| `https://www.googleapis.com/auth/script.send_mail` | nie | **tak (jedyny nowy)** |

Lista wynika z usług użytych w kodzie. Pliku `appsscript.json` nie ma w repozytorium, więc stan „przed" warto porównać w edytorze: **Przegląd → Zakresy OAuth projektu**. Skrypt nie używa Gmaila i nie ma dostępu do skrzynki.

### Test wysyłki i korekty sprzed wdrożenia

Funkcje poniżej uruchamia się w edytorze Apps Script (lista funkcji na górze, potem **Uruchom**), **na koncie, do którego należy automatyczna synchronizacja**. Najpierw wklej aktualny `Code.gs` (krok 4). Nowe zgody nie są potrzebne.

1. `sendTestEmail` wysyła jeden email, tylko na adres z `ZHR_KSEF_ADMIN_EMAIL`. Ma temat „KSeF: faktury wymagające uwagi (1)" i słowo TEST w treści.
2. `previewExistingCorrections` to **podgląd**. W dzienniku wykonania pokazuje, które korekty bez jednostki zostałyby przypisane, dokąd i do kogo poszedłby email. Niczego nie zmienia i nie wysyła.
3. Sprawdź listę. Email będzie wyglądał jak przy nowej korekcie, także przy starych. Jeśli któraś jest już opłacona, a nie chcesz maila „do zapłaty", przypisz jej jednostkę ręcznie (pójdzie zwykłe powiadomienie z Dysku).
4. `processExistingCorrections` robi to naprawdę: przypisuje jednostki, udostępnia PDF i wysyła emaile. Problemy trafiają do administratora w jednym mailu.

- Wiersze, które mają już jednostkę, są pomijane, więc ponowne uruchomienie nie wysyła maili drugi raz. Nie usuwaj jednostki z przetworzonego wiersza, bo wtedy zostanie on potraktowany jak nowy.
- Skrypt sprawdza każdy wiersz bez jednostki, więc przy kilkuset takich wierszach nie zdąży za jednym razem. Jeśli dziennik kończy się słowem „PRZERWANO" (limit czasu lub maili), uruchom tę samą funkcję ponownie. Dokończy od tego miejsca. Podsumowanie do administratora zaczyna się wtedy od „NIEDOKOŃCZONE". Nie sortuj Puli między takimi uruchomieniami.
- „Faktura korygowana X nie ma przypisanej jednostki" oznacza, że X jest znana, ale nikt nie wybrał jej jednostki. Wybierz ją dla X, a potem uruchom funkcję ponownie.
- Jeśli jednostkę usunięto z Konfiguracji (np. zakończony obóz), korekta i tak ją dostanie. Bez adresów w Uprawnieniach nikt nie dostanie emaila, a administrator zobaczy to w podsumowaniu.
- **Awaryjnie:** jeśli emaile do jednostek („Nowa faktura korygująca: ...") już wyszły, a w Puli brakuje jednostek, nie uruchamiaj ponownie `processExistingCorrections`. Uruchom `previewExistingCorrections` i porównaj listę z wysłanymi emailami. Jeśli się zgadza, uruchom `assignExistingCorrectionsWithoutEmail`: zapisze same jednostki, bez maili i udostępniania. Jeśli na liście jest korekta, o której nikt nie dostał maila, najpierw powiadom te osoby ręcznie, bo skrypt już tego nie zrobi.
- Korekta innej korekty może wymagać drugiego uruchomienia, bo ta pierwsza musi najpierw dostać jednostkę.

**Sprawdzenie:** w arkuszu menu **KSeF → Diagnostyka** powinno pokazać `ZHR_KSEF_ADMIN_EMAIL: ustawione`.

**Powrót do poprzedniej wersji:** wklej skopiowaną wcześniej treść `Code.gs` i zapisz.
