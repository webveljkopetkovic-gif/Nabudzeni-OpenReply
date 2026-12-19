# Nabudženi OpenReply (VDigital fork)

Ovo je naša verzija [OpenReply-a](https://github.com/diwennee/openreply), open-source zamene za ManyChat (MIT licenca). Dodali smo ono za šta Instagram nalozi obično plaćaju ManyChat, tako da ManyChat može da se ugasi.

| ManyChat danas | Ovde | Kako |
|---|---|---|
| Ključna reč (npr. "anksioznost"), pa 3 do 4 pitanja sa dugmićima, pa preuzima čovek | **Flow sa pitanjima** | Zvanični Meta API |
| Pozdravna poruka kad neko prvi put piše | **Prva poruka** | Zvanični Meta API |
| Poruka kad te neko zaprati | **Servis za nove pratioce** (`follow-welcome/`) | Nezvanični API, posebno, uz rizik |

Sve ostalo iz originalnog OpenReply-a i dalje radi: komentar u DM, javni odgovor ispod komentara, linkovi sa praćenjem klikova, follow gate, inbox, logovi. Originalno uputstvo je u [docs/OPENREPLY-README.md](docs/OPENREPLY-README.md).

## Šta je novo

**Flow sa pitanjima.** U kampanji se uključi "a question flow instead of a link" i upišu pitanja, a uz svako odgovori (svaki u svom redu).
- Odgovori su dugmići ispod poruke: do 10 po pitanju, do 20 karaktera svaki.
- Pitanje bez odgovora čeka da osoba otkuca odgovor.
- Kucanje se uvek računa kao odgovor. Dve brze poruke zaredom se spajaju u jedan odgovor.
- Posle poslednjeg odgovora ide završna poruka, a dalje piše čovek.
- Svi odgovori jedne osobe su u **DM Logs**, u redu sa statusom "Flow completed".
- Flow kreće od komentara na reel, od DM-a sa ključnom reči ili od prve poruke.

**Prva poruka.** Na vrhu kampanje se izabere "someone sends their first DM".
- Svako je dobije jednom.
- Šalje se samo kad nijedna kampanja sa ključnom reči nije odgovorila.
- Ljudi koji su pisali ranije, i dok je radio ManyChat, se preskaču.

**Servis za nove pratioce.** Instagram-ov zvanični API ne javlja nove pratioce, pa ovo radi poseban Python servis preko nezvaničnog API-ja, ulogovan kao vaš nalog. To krši Metina pravila i jedini je deo koji nosi rizik od bana. Ne šalje ništa dok se izričito ne uključi. Detalji su u [follow-welcome/README.md](follow-welcome/README.md).

## Pokretanje

Isti setup kao originalni OpenReply: web app na Vercelu, Postgres (Neon), Redis i worker koji šalje poruke (Oracle VM). Kompletno uputstvo je u [docs/setup.md](docs/setup.md).

Ono što je novo u odnosu na original:

1. **Baza.** Migracija `20261218120000_flows_and_first_dm` samo dodaje kolone i tabele. Vercel je pokreće sam pri buildu.
2. **Worker** mora da dobije isti kod, jer flow i prva poruka rade u njemu: `git pull`, `npm ci`, `npx prisma generate`, pa restart.
3. **Env na workeru:** `COMMENT_DM_MAX_PER_HOUR=90`, da Instagram ne blokira nalog zbog previše poruka.
4. **Env na Vercelu:** `CRON_SECRET` (novi dnevni cron `/api/cron/cleanup` čisti stare pomoćne podatke).
5. **Webhook:** polja `comments` i `messages`, kao i do sada.

### Besplatno na Render-u

`render.yaml` pravi jedan besplatan web servis u kome rade i web i worker (`scripts/start-all.sh`), plus besplatan Redis. Baza je Neon (besplatno), jer Render-ova besplatna baza ističe posle 30 dana.

1. Na Render-u: New, Blueprint, izaberi ovaj repo. Upiši `DATABASE_URL` (Neon, direktna adresa bez `-pooler`), `ENCRYPTION_KEY` (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`), Meta ključeve i mejl za login (`EMAIL_SERVER`, `EMAIL_FROM`, `ALLOWED_EMAILS`).
2. Na cron-job.org napravi pozive sa zaglavljem `Authorization: Bearer <CRON_SECRET>`: `/api/cron/attach-next-reel` na 5 minuta (ovo i drži servis budnim), a `/api/cron/refresh-tokens`, `/api/cron/snapshot-followers` i `/api/cron/cleanup` jednom dnevno.
3. U Meta aplikaciji webhook i OAuth redirect na adresu servisa (`https://<servis>.onrender.com/api/webhook` i `/api/instagram/callback`).

Ograničenja: 512 MB memorije (web i worker zajedno troše oko 400 MB u mirovanju), 750 besplatnih sati mesečno po Render nalogu (tačno za jedan servis), a Redis je samo u memoriji, pa poruke koje čekaju u redu propadaju pri restartu.

## Test na pravom reelu

Ukratko (sve je u [docs/izmene.md](docs/izmene.md)):

1. Prvo isprobati nov kod na test nalogu.
2. Instagram nalog dodati kao testera u Meta aplikaciji i povezati ga u OpenReply-u.
3. U OpenReply prepisati sve aktivne ManyChat ključne reči.
4. U mirno vreme dati OpenReply-u kontrolu nad razgovorima (Meta Business Suite, Conversation routing). Dok ManyChat drži razgovore, dugmići u flow-u ne rade.
5. Sa drugog naloga proći komentar, klikove, kucan odgovor, DM sa ključnom reči i prvu poruku. Proveriti DM Logs.
6. Ako sve radi, isključiti ManyChat. Ako ne, vratiti mu kontrolu.

## Metina pravila

- Automatske poruke idu samo u roku od 24 sata od poslednje poruke ili klika osobe. Flow ističe posle 24h, a follow-up može najkasnije 23h posle klika.
- Na komentar ide jedan privatni odgovor, u roku od 7 dana. Pod komentarom ide najviše jedan javni odgovor, i kad ga hvataju dve kampanje.
- Gde zakon traži (npr. korisnici u Nemačkoj), mora da piše da je poruka automatska. Najbolje je da to stoji u prvom pitanju.
- Odgovori iz flow-a mogu biti zdravstveni podaci. Radna kopija se briše posle 30 dana, a u DM Logs ostaje zapis.

## API pozivi

| Šta | Poziva |
|---|---|
| Flow sa 3 pitanja | 4 do 5 po osobi (svaka poruka je jedan poziv) |
| Prva poruka nove osobe | 3, jednom po osobi |
| Rezervna provera komentara | 1 na 15 minuta po nalogu, plus čitanje samo objava sa novim komentarima |
| Dashboard | samo kad se otvori, a podaci se u pregledaču čuvaju 15 do 30 minuta |

Metini limiti po nalogu: 750 privatnih odgovora na sat, 100 poruka u sekundi, 2 provere razgovora u sekundi.

## Testovi

```bash
npm test
# sa pravom bazom (pravi privremenu šemu i briše je):
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres npm test
# servis za nove pratioce:
cd follow-welcome && pip install -r requirements.txt pytest && pytest
```

## Gde su izmene

| Fajl | Šta |
|---|---|
| `lib/flows/` | Flow (koraci, stanje, odgovori) i provera prve poruke |
| `lib/queue/dm-worker.ts` | Slanje: komentar, klik, DM, prva poruka |
| `lib/polling/comment-reconciler.ts` | Rezervna provera komentara, čita samo promenjene objave |
| `components/campaign-builder.tsx` | Podešavanje flow-a i prve poruke u kampanji |
| `app/api/cron/cleanup/` | Dnevno čišćenje starih pomoćnih podataka |
| `prisma/migrations/20261218120000_flows_and_first_dm/` | Promene u bazi |
| `follow-welcome/` | Servis za nove pratioce |
| `docs/izmene.md` | Detaljno uputstvo, pravila i test |

## Licenca

MIT, kao i original. Original je napisao Diwen Huang ([diwennee/openreply](https://github.com/diwennee/openreply)), a izmene su VDigital.
