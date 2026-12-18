# Follow-welcome: poruka novim pratiocima

Mali odvojeni servis koji novom pratiocu pošalje prvu poruku. Radi pored OpenReply-a, ne unutar njega.

## Pre svega: rizik

Instagram-ov zvanični API ne javlja kad te neko zaprati, pa ovo ne može preko njega. Servis se zato loguje kao sam nalog preko Instagram-ovog nezvaničnog (mobilnog) API-ja, biblioteka `instagrapi`. To krši Instagram-ova pravila. Nalog može da dobije proveru ("checkpoint"), privremeno ograničenje slanja poruka ili, u gorem slučaju, blokadu.

Zato:

- Pusti ga samo uz izričitu saglasnost vlasnika naloga, jer je rizik na njenom nalogu.
- Prvih nekoliko dana ostavi ga u probnom režimu (`FOLLOW_WELCOME_ENABLED` nije `true`), pa gledaj log.
- Drži niske limite. Podrazumevano je najviše 8 poruka na sat i 40 dnevno, samo od 8 do 22h, sa 45 do 120 sekundi između poruka.
- Ako Instagram traži proveru ili kaže da usporiš, servis sam staje ili pravi pauzu. Ne pokreći ga ponovo odmah. Prvo se uloguj sa telefona i potvrdi da je sve u redu.

## Kako radi

Na svakih `POLL_MINUTES` minuta (podrazumevano 30):

1. Pročita najnovijih `FETCH_COUNT` pratilaca (podrazumevano 50).
2. Na prvom pokretanju samo zapiše trenutne pratioce i nikome ne šalje ništa. Postojeći pratioci nikad ne dobijaju poruku.
3. Svakom novom pratiocu pošalje prvu poruku iz OpenReply kampanje "someone sends their first DM" za taj nalog. Ako je ta kampanja flow sa pitanjima, šalje prvo pitanje, a odgovore ispiše kao listu, jer nezvanični API nema dugmiće.
4. Svaki pratilac se upisuje u tabelu `FollowerWelcome` u OpenReply bazi, pa niko ne dobije poruku dvaput.

Kad pratilac odgovori, odgovor stiže u OpenReply preko zvaničnog API-ja. OpenReply prepozna da ga je ovaj servis već pozdravio (po korisničkom imenu) i nastavlja flow od drugog pitanja, kao da je osoba sama prva pisala. Ne šalje mu ponovo pozdravnu poruku.

## Postavljanje

### 1. Login, jednom, na računaru

Login radi na računaru koji nalog već koristi, ne na serveru. Nov login sa servera skoro sigurno izaziva proveru.

```powershell
cd follow-welcome
py -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python login.py IME_NALOGA
```

Skripta traži lozinku i, ako treba, kod (2FA ili kod koji Instagram pošalje). Lozinku unosi vlasnik naloga ili neko kome je on dao pristup. Lozinka se ne čuva nigde. Rezultat je fajl `session.json`.

`session.json` je pun ključ za nalog. Ne stavljaj ga u git, Drive ili chat. Prebaci ga samo na server (npr. `scp`) i postavi prava `chmod 600 session.json`.

### 2. Server (isti Oracle VM gde radi OpenReply worker)

```bash
cd openreply/follow-welcome
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Promenljive okruženja:

| Promenljiva | Obavezna | Značenje |
|---|---|---|
| `DATABASE_URL` | da | Ista baza kao OpenReply (Neon URL) |
| `IG_USERNAME` | da | Korisničko ime naloga, mora biti povezan u OpenReply |
| `IG_SESSION_FILE` | ne | Putanja do `session.json` (podrazumevano `session.json`) |
| `FOLLOW_WELCOME_ENABLED` | ne | `true` da stvarno šalje. Bez toga je probni režim |
| `FOLLOW_WELCOME_MESSAGE` | ne | Poruka umesto one iz OpenReply kampanje. `{username}` se menja imenom |
| `POLL_MINUTES` | ne | Na koliko minuta proverava (30). Jedan poziv po proveri |
| `FETCH_COUNT` | ne | Koliko najnovijih pratilaca čita (50) |
| `MAX_PER_HOUR` / `MAX_PER_DAY` | ne | Limiti slanja (8 / 40) |
| `SEND_HOURS` | ne | Sati slanja, npr. `8-22` |
| `TZ_NAME` | ne | Vremenska zona za sate slanja (`Europe/Belgrade`) |

Primer systemd servisa (`/etc/systemd/system/follow-welcome.service`):

```ini
[Unit]
Description=Follow-welcome bot
After=network-online.target

[Service]
WorkingDirectory=/home/ubuntu/openreply/follow-welcome
EnvironmentFile=/home/ubuntu/openreply/follow-welcome/.env
ExecStart=/home/ubuntu/openreply/follow-welcome/.venv/bin/python follow_welcome.py
Restart=on-failure
RestartSec=600
RestartPreventExitStatus=2

[Install]
WantedBy=multi-user.target
```

Posle obične greške systemd ga ponovo pokreće za 10 minuta. Kad Instagram traži proveru ili sesija istekne, servis izlazi sa kodom 2 i ostaje ugašen (`RestartPreventExitStatus=2`), jer bi ponovno pokretanje sa mrtvom sesijom samo ponavljalo neuspešne pozive sa servera. Tada se vlasnik naloga uloguje sa telefona, potvrdi proveru, pa ponoviš korak 1 i `systemctl start follow-welcome`.

### 3. Uključivanje

1. U OpenReply-u napravi i pusti kampanju "someone sends their first DM".
2. Pokreni servis bez `FOLLOW_WELCOME_ENABLED`. Prvo pokretanje samo zapiše pratioce.
3. Par dana gledaj log (`journalctl -u follow-welcome -f`). Redovi `DRY RUN: would greet` pokazuju kome bi i šta poslao.
4. Kad sve izgleda dobro i vlasnik naloga se složi, dodaj `FOLLOW_WELCOME_ENABLED=true` i restartuj. Ko je zapisan u probnom režimu ne dobija poruku ni posle uključivanja, da niko ne dobije pozdrav danima nakon što je zapratio.

## Testovi

```bash
.venv/bin/pip install pytest
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres .venv/bin/pytest
```

Testovi sa bazom prave privremenu šemu iz OpenReply migracija i brišu je na kraju.
