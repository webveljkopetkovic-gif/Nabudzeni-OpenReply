# Izmene: flow sa pitanjima, prva poruka, poruka novim pratiocima

Ovaj fork dodaje tri stvari za koje se inače koristi ManyChat.

| ManyChat danas | Ovde | Kako |
|---|---|---|
| Ključna reč (npr. "anksioznost"), pa 3 do 4 pitanja sa dugmićima, pa preuzima čovek | **Flow sa pitanjima** | Zvanični Meta API |
| Pozdravna poruka kad neko prvi put piše | **Prva poruka (first DM)** | Zvanični Meta API |
| Poruka kad te neko zaprati | **Follow-welcome servis** | Nezvanični API, odvojen servis, uz rizik. Vidi `follow-welcome/README.md` |

## 1. Flow sa pitanjima

U kampanji, u delu "And then, they will get", uključi **a question flow instead of a link**. Za svako pitanje upišeš tekst i odgovore, svaki u svom redu.

- Odgovori su dugmići ispod poruke. Najviše 10 po pitanju, do 20 karaktera svaki.
- Pitanje bez odgovora čeka da osoba otkuca odgovor (npr. "Napiši malo detaljnije").
- Kucanje se uvek računa kao odgovor, i kad pitanje ima dugmiće, pa niko ne ostane zaglavljen.
- Ako osoba pošalje dve poruke jednu za drugom (u roku od 8 sekundi), druga se dopisuje na prethodni odgovor i ne preskače sledeće pitanje.
- Posle poslednjeg odgovora ide poruka iz polja "Message after the last answer" (ako je upisana), a dalje razgovor vodi čovek u inboxu.
- Flow ističe posle 24 sata bez odgovora, koliko traje Instagramov prozor za poruke.
- Odgovori se vide u **Logs**: za svaki završen flow postoji red sa svim odgovorima.

Flow može da krene na tri načina:

- **Komentar na reel.** Prvo pitanje ide kao privatni odgovor na komentar. Takva poruka može da ima najviše 3 dugmeta. Ako prvo pitanje ima više odgovora, oni se ispišu kao tekst, a builder na to upozori. Drugo rešenje je da uključiš "an opening DM": tada prva poruka ima dugme (npr. "Počni"), a pitanja kreću posle klika, sa svim dugmićima.
- **DM sa ključnom reči** (uključeno "also reply when someone DMs these words").
- **Prva poruka** (vidi dole).

Kad je flow uključen, link, follow gate i follow-up poruka se ne koriste. U flow poruke ne ide nijedan link, po Olginom pravilu.

## 2. Prva poruka (first DM)

Na vrhu kampanje izaberi **someone sends their first DM**. Tada kampanja nema reel ni ključne reči. Šalje ili običnu poruku (polje sa DM-om) ili flow sa pitanjima.

- Svaka osoba je dobije samo jednom.
- Šalje se samo kad nijedna kampanja sa ključnom reči nije odgovorila na tu poruku.
- Ljudi koji su nalogu pisali ranije (i dok je radio ManyChat) se preskaču. OpenReply to proveri u istoriji razgovora preko API-ja. Ako Instagram ne odgovori na tu proveru, poruka se ne šalje, a u Logs ostaje red sa objašnjenjem. Bolje je da poneko ostane bez pozdrava nego da stari kontakt dobije poruku kao da je nov.
- Ako za isti nalog postoji više ovakvih kampanja, radi najstarija aktivna.

## 3. Poruka novim pratiocima

Zvanični API ne javlja nove pratioce, pa ovo radi odvojeni Python servis u folderu `follow-welcome/`, preko Instagram naloga. Šalje prvu poruku iz kampanje "first DM". Kad osoba odgovori, OpenReply nastavlja flow od drugog pitanja. Rizik i postavljanje su opisani u `follow-welcome/README.md`. Servis ne šalje ništa dok se izričito ne uključi.

## Metina pravila i kako ih kod poštuje

| Pravilo | Šta radimo |
|---|---|
| Automatske poruke samo u roku od 24h od poslednje poruke ili klika osobe | Flow šalje sledeće pitanje samo na njen odgovor. Flow ističe posle 24h. Follow-up poruka sme najviše 23h posle klika (ranije 24h, što Instagram odbija). |
| Na komentar jedan privatni odgovor, u roku od 7 dana | Postojeći kod šalje jedan i proverava komentare samo 72h unazad. |
| Gde zakon traži (npr. korisnici u Nemačkoj), mora da piše da je odgovor automatski | Napiši to u prvom pitanju, npr. "Ovo je automatska poruka". Meta preporučuje to i gde nije obavezno. Poruke ne treba da izgledaju kao da ih lično piše vlasnik naloga. |
| Instagram zna da blokira nalog pri velikom broju poruka (zabeleženo već oko 85 do 134 na sat) | Na workeru obavezno `COMMENT_DM_MAX_PER_HOUR=90`. Višak komentara čeka u redu, ne propada. |
| Automatizacija samo preko Metinih zvaničnih API-ja | Flow i prva poruka idu zvanično. **Follow-welcome servis ne ide**: on je jedini deo koji krši Metina pravila i jedini nosi rizik od bana. Ne pali ga bez saglasnosti vlasnika naloga, ili obriši folder `follow-welcome/`. |
| Podaci korisnika | Odgovori iz flow-a mogu biti zdravstveni podaci. Radna kopija (`FlowSession`) se briše posle 30 dana (dnevni cron `/api/cron/cleanup`), a red u Logs ostaje kao zapis tima. Zahtevi za brisanje idu preko strane `/data-deletion`. |

## Puštanje u rad

1. Kod ide na naš fork na GitHubu.
2. **Baza.** Migracija `20261218120000_flows_and_first_dm` samo dodaje kolone sa podrazumevanim vrednostima i nove tabele, postojeći podaci ostaju netaknuti. Vercel je pokreće sam pri buildu (`vercel-build` radi `prisma migrate deploy`).
3. **Worker** (Oracle VM) mora da dobije novi kod, jer flow i prva poruka rade u njemu: `git pull`, `npm ci`, `npx prisma generate`, pa restart workera. Ako se web app ažurira a worker ne, klikovi na flow dugmiće neće raditi.
4. **Env na workeru:** `COMMENT_DM_MAX_PER_HOUR=90`. Na Vercelu mora da postoji `CRON_SECRET` (već se koristi za ostale cron poslove), jer ga koristi i novi dnevni cron za čišćenje.
5. **Webhook.** Moraju biti pretplaćena polja `comments` i `messages`, kao i do sada. Klik na odgovor (quick reply) stiže kao `messages`. Ako klikovi na dugmiće ne stižu, u Meta dashboardu proveri i polje `messaging_postbacks`, ako ga nudi.

## Test na pravom reelu

1. Instagram nalog je tester na Meta aplikaciji i prihvatio je poziv, a aplikacija je objavljena (Live).
2. Napravi flow kampanju na jednom reelu i na tom reelu ugasi ManyChat automatizaciju, da na isti komentar ne odgovaraju oba.
3. **Važno:** dok je ManyChat povezan, on drži razgovore. Prvo pitanje (privatni odgovor) stiže, ali klik na odgovor pada sa greškom "not the thread owner". Zato pravi test flow-a znači i prebacivanje: ManyChat se isključi (Settings, Instagram, Disconnect channel), a OpenReply dobije "Access all conversations" i "Take control of conversations" u Meta Business Suite (Settings, Integrations, Conversation routing, Partner apps). Vidi `docs/setup.md`, deo "Migrating from ManyChat".
4. Sa drugog naloga komentariši reel, odgovori na pitanja, pa proveri Logs.

## Testovi

```bash
npm test
# testovi sa pravom bazom (prave privremenu šemu i brišu je):
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres npx vitest run __tests__/flows.db.test.ts
```

Novi testovi: `__tests__/flows.test.ts` (logika i worker), `__tests__/flows.db.test.ts` (Postgres), `follow-welcome/test_follow_welcome.py`.
