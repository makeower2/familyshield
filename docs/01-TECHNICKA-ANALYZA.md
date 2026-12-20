# FamilyShield – Technická analýza (Fáze 0)

Stav: **návrh k schválení – nic není implementováno.**
Značení jistoty: **[Jisté]** pevné důkazy / ověřená vlastnost platformy · **[Pravděpodobné]** silný úsudek · **[Odhad]** doplňuji mezery, před implementací nutno ověřit prototypem.

---

## 0. Nepříjemné závěry na úvod

1. **Zadání jako celek není splnitelné na všech platformách stejně.** Samsung (Tizen) a LG (webOS) TV nedovolují aplikaci třetí strany zasahovat do provozu jiných aplikací. Na nich lze filtrovat jen na úrovni sítě (DNS na routeru/Hubu) a nabídnout vlastní přehrávač. **[Jisté]**
2. **Reklamy v oficiální aplikaci YouTube nelze blokovat legálně.** Reklamy se doručují ze stejných domén jako video, takže DNS je nerozliší. Cokoli víc (patchování aplikace, MITM) porušuje podmínky služby. Dostupné jsou jen: vlastní přehrávač přes oficiální IFrame API (reklamy se v něm přehrají, skrýt je nesmíme) a rodičovské schvalování videí/kanálů. **[Jisté]**
3. **Obrazovou a zvukovou analýzu videí z YouTube nelze provádět.** Podmínky YouTube API Services zakazují stahování obsahu a oddělování audio/video složky; přepisy cizích videí přes `captions.download` vyžadují oprávnění vlastníka videa. Pro YouTube zbývá **metadata + náhledový obrázek** (a ten jen po ověření podmínek). Plná analýza obrazu/zvuku je možná jen pro obsah, který máme legálně lokálně (vlastní knihovna rodiny, soubory, jiné služby bez zákazu). **[Pravděpodobné]**
4. **Klasifikátor „brainrotu“ nebude spolehlivý bez vlastního označeného datasetu**, který zatím neexistuje. První verze bude mít vysokou chybovost. Proto je primární ochranou **allowlist (schválené kanály) pro mladší děti**; klasifikátor je pomocník a řadí „neznámé“ do fronty ke schválení. **[Pravděpodobné]**
5. **„Ding Ding Ding Doom“ neumím ověřit jako ustálený pojem.** Nebudu předstírat, že mám jeho definici. Kategorie bude definována **příklady od rodiče** (nahlášená videa → trénink/pravidla) a obecnými rysy (extrémně rychlé střihy, syntetický hlas, hlasité opakující se zvukové podněty). **[Odhad]**
6. **Na nespravovaném Androidu dokáže odhodlané dítě ochranu vypnout** (vypnout VPN, odinstalovat). Skutečné zabezpečení vyžaduje režim *Device Owner* (nastavení při prvním spuštění / po resetu). Bez něj umíme jen **detekovat a okamžitě upozornit rodiče**. **[Jisté]**
7. **Žádná ochrana není 100 %.** Aplikace s pevně zakódovaným DoH/DoT, reklamy z domén shodných s obsahem (first-party) a reklamy vykreslené uvnitř hry projdou. Uživatelské texty nesmí slibovat opak. **[Jisté]**

### Místa, kde navrhuji jiný postup než zadání

- **Nesouhlasím, protože** zadání nabízí „kombinaci DNS, lokální VPN a dalších legálních technik“ jako jednotný adblock pro všechny platformy. **Místo toho navrhuji** vrstvený model „nejlepší dostupná vrstva na platformu“ (viz §4) a explicitní matici schopností zobrazenou i uživateli. **Rizikem tvého přístupu je** falešný pocit bezpečí na TV a v YouTube aplikaci.
- **Nesouhlasím, protože** klasifikace jako hlavní mechanismus ochrany dětí je nespolehlivá. **Místo toho navrhuji** „allowlist-first“ pro věk do ~10 let, klasifikaci jako pomocnou vrstvu pro starší. **Rizikem tvého přístupu je** buď záplava falešných blokací pohádek, nebo propuštěný škodlivý obsah.
- **Nesouhlasím, protože** vlastní kód pro DNS, VPN, klasifikaci, dashboard i 5 platforem naráz je pro malý tým neudržitelný. **Místo toho navrhuji** postupné vydávání: Hub + Windows/Linux + Android telefon jako MVP, TV až po ověření.

---

## 1. Rozbor zadání a předpoklady

| Oblast | Poznámka |
|---|---|
| Cílová skupina | Rodina, jeden „household“ s 1–N rodiči, 1–N dětí, 1–N zařízení |
| Primární hodnoty | Bezpečí dětí > soukromí > nízká spotřeba > funkce navíc |
| Provoz | Zdarma, open-source, bez reklam, bez povinné cloudové služby |
| Předpoklad týmu **[Odhad]** | 1–2 vývojáři + AI asistence; odhady v §10 se tomu přizpůsobují |
| Jurisdikce **[Pravděpodobné]** | ČR/EU: GDPR; souhlas dítěte se zpracováním údajů v ČR od 15 let – před vydáním ověřit právníkem |
| Neřešíme | Obcházení DRM, stahování videí z YouTube, MITM cizích HTTPS aplikací, patchování cizích aplikací |

---

## 2. Architektura systému

### 2.1 Princip: **Offline-first, Hub volitelný, cloud nepovinný**

```
                ┌───────────────────────────────────────────────┐
                │  PARENT HUB  (doma: PC / Raspberry Pi / NAS)  │
                │  • Policy server + SQLite                     │
                │  • Dashboard (web/PWA)                        │
                │  • Síťový DNS resolver (pro TV a vše v LAN)   │
                │  • Klasifikační služba (ONNX, lokálně)        │
                │  • Updater blocklistů (stahuje, ověřuje)      │
                └───────┬──────────────┬────────────────┬───────┘
                        │ TLS+podpisy  │                │ DNS (LAN)
          ┌─────────────┴──┐   ┌───────┴────────┐   ┌───┴──────────────┐
          │ Android agent  │   │ Win/Linux agent│   │ TV (Tizen/webOS/ │
          │ VPN+DNS engine │   │ DNS stub+daemon│   │ Android TV bez   │
          │ lokální pravidla│  │ lokální pravidla│  │ agenta) → DNS +  │
          │ funguje offline│   │ funguje offline │   │ vlastní přehrávač│
          └────────────────┘   └─────────────────┘   └──────────────────┘
                                   ▲
              volitelně: veřejný statický zdroj (GitHub Releases/Pages)
              podepsané balíky blocklistů a modelů – bez serveru, zdarma
```

**Klíčová rozhodnutí**

1. **Agent je samostatný.** Každý agent drží plnou lokální kopii pravidel a blocklistů a filtruje bez Hubu i bez internetu. Hub jen synchronizuje politiku a sbírá statistiky. **[Jisté – návrh]**
2. **Žádný povinný cloud.** „Online vrstva“ = (a) stahování podepsaných balíků ze statického hostingu, (b) volitelné dotazy na YouTube Data API z Hubu (ne z dětského zařízení). **[Jisté – návrh]**
3. **Těžká analýza běží na Hubu, ne na dětském zařízení** (baterie, RAM). Dětské zařízení posílá jen identifikátory (ID videa, doména), ne obsah. **[Jisté – návrh]**
4. **Dálkový přístup rodiče mimo domov:** WireGuard tunel do Hubu (vestavěný průvodce) nebo Cloudflare Tunnel (bezplatný, ale třetí strana – jen po schválení). Bez toho funguje správa v domácí síti a agenti jedou s posledními pravidly. **[Pravděpodobné]**
5. **Push upozornění:** výchozí = ntfy/UnifiedPush (self-hosted/volné); FCM jen jako volitelná možnost (Google závislost). **[Pravděpodobné]**

### 2.2 Sdílené jádro

`fs-core` (Rust knihovna, žádné OS závislosti):
- parser/builder DNS paketů, rozhodovací engine (pravidla → verdikt),
- datová struktura blocklistů (FST/trie nad obrácenými labely domén; ~1 M domén v řádu desítek MB, hledání O(délka domény)) **[Odhad velikosti – změřit]**,
- evaluator rodičovských pravidel (profil, čas, kategorie, citlivost),
- ověřování podpisů balíků (Ed25519).

Důvod: jedna implementace logiky = jeden soubor testů pro Android, Windows, Linux, Hub i TV-proxy. Rust: malá paměť, bezpečnost paměti, křížová kompilace (Android NDK přes JNI/UniFFI, Windows, Linux, ARM64 pro RPi). **[Pravděpodobné]**
*Alternativa:* Go + gomobile (jednodušší, větší binárky a RAM). Rozhodnutí v §11.

---

## 3. Moduly

| ID | Modul | Odpovědnost | Platformy | Priorita |
|---|---|---|---|---|
| M0 | **fs-core** | DNS engine, matcher, pravidla, podpisy | všechny | P0 |
| M1 | **AdBlock Engine** | blocklisty, whitelisty, stats, přesměrování, per-device nastavení | všechny kromě TV (jen přes Hub DNS) | P0 |
| M2 | **Family Protection** | PIN, profily, věkové kategorie, časové limity, přísný režim, schvalování | vše | P0 |
| M3 | **Hub** | policy API, DB, sync, DNS resolver, updater | Linux/Win/RPi/Docker | P0 |
| M4 | **Dashboard** | responzivní web/PWA servírovaný Hubem | prohlížeč | P1 |
| M5 | **Android Agent** | VpnService, DNS, UsageStats, Device Owner režim | Android telefon/tablet | P1 |
| M6 | **Desktop Agent** | Win služba, Linux démon, tray UI | Win, Linux | P1 |
| M7 | **YouTube Guard** | allow/deny kanály a videa, fronta schvalování, historie | Hub + Android + desktop | P2 |
| M8 | **Safe Player** | vlastní přehrávač schválených videí (IFrame API) | web/PWA, Android TV, Tizen, webOS | P2 |
| M9 | **Kids Content Guard** | klasifikace obsahu, citlivost, kalibrace | Hub (lokálně) | P2–P3 |
| M10 | **TV klienti** | Android/Google TV app; Tizen/webOS web apps | TV | P3 |
| M11 | **Update & Signing** | podepisování balíků, verzování, rollback ochrana | build/CI + agenti | P0 (základ) |
| M12 | **Privacy & Data** | export/mazání dat, retence, audit | vše | P1 |

---

## 4. Matice schopností a technická omezení platforem

Legenda: ● plně · ◐ částečně/s omezením · ○ nelze

| Schopnost | Android tel./tablet | Android/Google TV | Windows | Linux | Samsung Tizen | LG webOS |
|---|---|---|---|---|---|---|
| DNS filtrování celého zařízení | ● (VpnService) | ◐ (VpnService, ne každé zařízení; jinak DNS z Hubu) | ● | ● | ◐ (jen DNS nastavené v síti/TV ručně) | ◐ (dtto) |
| Blokování reklam uvnitř aplikací/her | ◐ (jen reklamní domény; ne first-party reklamy) | ◐ | n/a (aplikace jsou webové/desktop) | n/a | ○ | ○ |
| Reklamy na webu | ◐ (DNS; kosmetické filtry jen v prohlížeči s rozšířením) | ○ | ◐ (DNS + doporučit uBlock Origin v prohlížeči) | ◐ | ○ | ○ |
| Reklamy v oficiální YouTube aplikaci | ○ | ○ | ○ | ○ | ○ | ○ |
| Rodičovský PIN, profily, limity | ● | ◐ (vlastní launcher/aplikace) | ● | ● | ◐ (jen uvnitř naší aplikace) | ◐ (dtto) |
| Zablokování cizí aplikace | ◐ (Device Owner: ano; jinak jen overlay/UsageStats) | ◐ | ◐ (spuštění procesů – AppLocker/služba) | ◐ | ○ | ○ |
| Ochrana proti vypnutí dítětem | ◐ (Device Owner ●; bez něj ○ + alarm) | ◐ | ◐ (účet dítěte bez admin práv ●) | ◐ (dtto) | ○ (dítě změní DNS v nastavení; lze zamknout PINem TV) | ○ |
| Čtení názvu videa v cizí aplikaci | ◐ Accessibility (citlivé, omezeno politikou Play; jen sideload/F-Droid, volitelné) | ◐ | ○ | ○ | ○ | ○ |
| Vlastní přehrávač schválených videí | ● | ● | ● (web/PWA) | ● | ◐ (web app, nutný dev režim/certifikace) | ◐ (webOS app; dev režim má expiraci) |

### 4.1 Android telefon/tablet **[Jisté, pokud není uvedeno jinak]**
- **VpnService**: lokální VPN, zachytí DNS (a volitelně celý IP provoz). Pro MVP **pouze DNS** přesměrováním na virtuální rozhraní – nejnižší spotřeba. Plný paket routing až později.
- **Private DNS (DoT)** jako záložní režim bez VPN; vyžaduje hostname resolveru, nelze filtrovat bez vlastního DoT serveru (Hub může poskytovat) **[Pravděpodobné]**.
- **Bez HTTPS inspekce:** od Androidu 7 aplikace důvěřují jen systémovým CA; certificate pinning. Nebudeme nasazovat MITM. Z toho plyne: **filtrujeme domény, ne URL/obsah.**
- **Device Owner** (`DevicePolicyManager`): zámek VPN („always-on + lockdown“), zákaz odinstalace, zákaz resetu, zákaz bezpečného režimu. Nastavuje se jen na zařízení bez účtů / po resetu (QR provisioning nebo `adb`). Je to jediná skutečná ochrana proti dítěti.
- **UsageStatsManager** (oprávnění uživatele) pro časové limity a zjištění popředí; **overlay** pro zamykací obrazovku.
- **Accessibility Service** pro čtení titulků v YouTube aplikaci: *nedoporučuji jako výchozí*; politika Google Play omezuje použití; křehké vůči změnám UI; riziko soukromí. Volitelný režim, vypnutý standardně.
- **Distribuce:** F-Droid a GitHub Releases (zdarma). Google Play má jednorázový poplatek vývojáře a přísná pravidla pro VPN a sledování dětí → **placené, vyžaduje schválení.**

### 4.2 Android TV / Google TV
- Leanback UI, ovládání dálkovým ovladačem **[Jisté]**. VpnService existuje, ale některé TV boxy/firmware jej omezují nebo chybí Private DNS **[Pravděpodobné – ověřit na 2–3 zařízeních]**.
- Reklamy na domovské obrazovce a v systémových doporučeních nelze blokovat třetí stranou; blokovat lze jen DNS domény.
- Realistický cíl: DNS z Hubu (nastavení routeru nebo DHCP) + náš „FamilyShield Player“ + volitelný VPN agent.

### 4.3 Samsung Tizen
- Aplikace = webové aplikace (HTML/JS), distribuce přes Samsung Seller Office nebo vývojářský režim. **Žádné VPN API, žádný přístup k provozu jiných aplikací.** **[Jisté]**
- DNS lze nastavit ručně v síťových nastaveních TV (nelze vynutit zevnitř aplikace).
- Co můžeme: (1) DNS na routeru / Hubu, (2) vlastní přehrávač jako web app, (3) PIN pouze uvnitř naší aplikace.
- Dítě může DNS změnit, pokud TV nemá zamčená nastavení PINem TV. Dokumentovat.

### 4.4 LG webOS
- Stejný model jako Tizen: web aplikace, *Developer Mode* (sideload s periodickým obnovováním) nebo LG Content Store **[Pravděpodobné]**.
- Žádný systémový filtr z aplikace. Stejné závěry jako Tizen.

### 4.5 Windows
- Lokální **DNS stub** (služba) + nastavení systémového DNS na 127.0.0.1; ochrana proti změně = účet dítěte bez administrátorských práv.
- Hlubší filtrování paketů (WinDivert/WFP) je možné, ale vyžaduje podepsaný ovladač (WinDivert) → **vyšší náklady a riziko AV falešných poplachů**; odloženo.
- **Webové reklamy:** DNS neřeší kosmetické filtry; doporučit a dokumentovat uBlock Origin v prohlížeči (vlastní rozšíření nevyvíjet). Chrome MV3 omezil rozšíření blokující požadavky.
- Hardcoded DoH v prohlížečích (Chrome/Firefox) obchází DNS → řízeno policy (GPO/registr) pro vypnutí, v rozsahu práv.

### 4.6 Linux
- `systemd-resolved` / lokální stub + `nftables` přesměrování portu 53, démon `systemd`, nízké nároky.
- Stejné omezení: dítě s právy správce ochranu vypne.

### 4.7 iOS (později)
- Network Extension (DNS Proxy / DNS Settings) a Screen Time API (FamilyControls) existují, ale vyžadují Apple Developer účet (placený) a entitlementy. Mimo scope P0–P3, **vyžaduje schválení nákladu.** **[Jisté]**

---

## 5. YouTube – co lze a co ne

### 5.1 Oficiální aplikace YouTube (na dětském zařízení) – co jsme schopni dělat
| Funkce | Možnost |
|---|---|
| Blokovat YouTube úplně (DNS/app block) | ● |
| Povolit YouTube jen podle času | ● (UsageStats/Device Owner) |
| Blokovat konkrétní video/kanál **uvnitř** aplikace | ○ bez Accessibility; ◐ s ním (křehké, volitelné) |
| Blokovat reklamy | ○ |
| Řídit doporučené | ○ |
| Rodičovské schvalování | ◐ jen přes Accessibility, jinak ne |

**Závěr [Jisté]:** pro skutečnou kontrolu doporučuji u mladších dětí **nenechat oficiální YouTube aplikaci povolenou** a nabídnout **FamilyShield Player** (nebo oficiální YouTube Kids / Supervised Experience, které nemá smysl konkurenčně duplikovat – doporučit jako alternativu).

### 5.2 Vlastní přehrávač (M8)
- Technicky: YouTube **IFrame Player API** (oficiální, povolené) v našem UI (web/PWA, Android WebView, Tizen/webOS web app).
- Povinnosti/omezení dle podmínek (ověřit aktuální znění před vydáním): přehrávač nesmí být skrytý/zmenšený pod minimum, nesmí se zasahovat do reklam, nesmí se stahovat ani oddělovat zvuk. Reklamy se zobrazí (nelze je potlačit). Videa s vypnutým embedováním se nepřehrají.
- Naše pravidla: přehrávat jen videa schválená (allowlist kanálu/ID), bez doporučených, bez komentářů, bez autoplaye dalšího videa.
- Pro metadata: **YouTube Data API v3** (klíč zdarma, výchozí kvóta ~10 000 jednotek/den; `videos.list` ≈ 1 jednotka, `search.list` ≈ 100) **[Pravděpodobné – ověřit v dokumentaci]**. Dotazy dělá Hub, výsledky cache do SQLite s respektem k omezení doby uložení (podmínky vyžadují obnovení/smazání po 30 dnech **[Pravděpodobné – ověřit]**).
- Užitečná pole: `snippet` (název, popis, kanál, kategorie, jazyk), `status.madeForKids`, případně `status.containsSyntheticMedia` (označení syntetického obsahu) **[Pravděpodobné – ověřit dostupnost]**.

### 5.3 Co Kids Content Guard na YouTube **nemůže**
- Analyzovat obraz a zvuk (viz §0.3).
- Získat přepis cizích videí oficiální cestou. Neoficiální scrapery přepisů **nepoužijeme** (porušení podmínek).
- Z toho plyne: na YouTube klasifikujeme z **názvu, popisu, kanálu, značek, kategorie, stáří kanálu, frekvence nahrávání, náhledu (po ověření podmínek)**. Přesnost nižší než u plné analýzy; kompenzujeme schvalovací frontou.

---

## 6. Kids Content Guard (M9)

### 6.1 Verdikty
`SAFE` (bezpečný) · `UNKNOWN` (neznámý) · `SUSPICIOUS` (podezřelý) · `INAPPROPRIATE` (nevhodný) · `HIGH_RISK` (vysoce rizikový)

### 6.2 Vstupy a váhy (dle dostupnosti; chybějící vstup se nepočítá, snižuje jistotu)
1. Název, popis, tagy – textový model.
2. Informace o kanálu – reputační skóre (historie, schválení rodiči, rodinná sdílená data volitelně, neživé).
3. Náhled – obrazový model (po ověření podmínek).
4. Přepis – jen tam, kde je legálně dostupný (vlastní přehrávač s titulky poskytnutými API vlastníka, lokální soubory).
5. Zvuk – YAMNet-třída modelu (Apache 2.0) pro události: křik, alarm, extrémní hlasitost, opakující se vzorce – **jen lokální obsah**.
6. Obraz (snímky) – lehký CNN (MobileNetV3) / CLIP-small zero-shot – **jen lokální obsah**.

### 6.3 Architektura klasifikace
```
Vstup ─► Extraktory příznaků ─► [text embed] [kanál] [náhled] [audio] [video]
                                   └───────────────┬───────────────┘
                 Fúze (vážená + kalibrace na jistotu, ne klíčová slova)
                                         │
                       skóre kategorií 0..1 + jistota 0..1
                                         │
          Prahy podle profilu: věk × citlivost (1–5) × „přísný režim“
                                         │
                           verdikt + vysvětlení (důvody)
```
- Kategorie: `brainrot`, `ai_slop`, `doom_audio_pattern` (uživatelsky definovaná), `scary`, `violence`, `adult`, `manipulative_ads`, `impersonates_kids_show`, `safe_kids`.
- **Text:** vícejazyčný embedding (např. malý multilingual model, kvantizovaný ONNX ~100 MB; **[Odhad]**) + lehká klasifikační hlava; čeština nutná.
- **Ochrana před falešnými blokacemi pohádek:** *whitelist známých licencí/kanálů* (ověřené pohádkové kanály, veřejnoprávní vysílatelé), „strašidelné“ pohádky (čert, vlk) mají nižší váhu pro `scary` při věku ≥ 5; hranice kalibrovány na vlastní testovací sadě pohádek (Pat a Mat, Krteček, Sandmännchen…).
- **Impersonace dětských pořadů:** podobnostní skóre názvu/náhledu vůči katalogu známých pořadů *plus* nesoulad s kanálem (neověřený kanál používající značku).
- **Učení:** rodič označí „správně/špatně“ → lokální korekce prahů a kanálových reputací (bez odesílání dat). Federované sdílení **ne** (soukromí).

### 6.4 Metriky a cíle **[Odhad – musí se ověřit]**
- Falešné blokování pohádek (FPR na kurátorované sadě) ≤ 1 % při výchozí citlivosti.
- Recall `HIGH_RISK` ≥ 90 % na vlastní sadě (po nasbírání).
- Dokud nejsou metriky změřené, UI zobrazí „experimentální“ a výchozí chování = fronta ke schválení.

### 6.5 Datasety a licence
Veřejné datasety použít jen s kompatibilní licencí; označený česky/slovensky dataset pro „brainrot“ **neexistuje** – bude se budovat z rodičovských nahlášení (opt-in), ručního označení týmem a syntetických příkladů. **[Pravděpodobné]**

---

## 7. AdBlock Engine (M1)

### 7.1 Pipeline
```
DNS dotaz ─► normalizace ─► per-device pravidla
   ├─ vlastní whitelist? → ALLOW
   ├─ vlastní blacklist? → BLOCK
   ├─ rodičovské kategorie/profil (čas, schválené)? → BLOCK/ALLOW
   ├─ blocklisty (reklamy/trackery/malware/phishing) → BLOCK (NXDOMAIN / 0.0.0.0)
   └─ jinak → upstream (DoT/DoH resolver nebo systémový) → cache → odpověď
```
- Upstream: výchozí systémový resolver; volitelně šifrovaný (DoT/DoH) na veřejný resolver dle volby uživatele. Žádný upstream povinný.
- CNAME uncloaking: kontrola řetězce CNAME proti blocklistu (první strana skrývající tracker) **[Pravděpodobné]**.
- Škodlivé přesměrování: blokace domén ze seznamů malware/phishing (URLhaus, Phishing Army aj. – ověřit licence) a *safe search* vynucení pro známé vyhledávače přes DNS (CNAME `forcesafesearch`) **[Pravděpodobné]**.
- Statistiky: čítače po hodinách (blokované / povolené / podle kategorie / podle domény top-N), uložené lokálně; Hub agreguje; detailní log volitelně a s retencí.

### 7.2 Blocklisty (ke schválení výběru a licencí)
Kandidáti: HaGeZi, StevenBlack hosts, AdGuard DNS filter, EasyList (domény), URLhaus (malware), seznam pro dospělé (např. StevenBlack porn extension). Pro každý: ověřit **licenci a podmínky redistribuce** před zabalením. Alternativa = stahovat při instalaci od zdroje (bez redistribuce).

### 7.3 Realistické očekávání
Obvykle odfiltruje velký podíl reklamních a sledovacích domén (**[Odhad]** 70–95 % podle aplikace), ale neodfiltruje first-party reklamy (YouTube, Facebook, Instagram, Twitch, reklamy vložené do streamu). Dashboard zobrazí „co jsme zablokovali“, ne „zbylé reklamy nejsou“.

### 7.4 Obcházení DoH
- Na Hubu: blokace známých DoH/DoT endpointů (seznam), přesměrování TCP/UDP 53 na Hub, blokace 853 pro nepovolené cíle.
- Bez kontroly routeru: omezeno. Dokumentovat.

---

## 8. Family Protection (M2)

- **Rodičovský PIN:** 4–8 číslic nebo heslo; Argon2id (paměťová náročnost kalibrovaná na zařízení), sůl, omezení pokusů (exponenciální prodleva, trvalé zamčení po N pokusech s upozorněním), PIN nikdy neopustí zařízení v čitelné podobě; v Androidu hash chráněn klíčem v Keystore.
- **Profily dětí:** věk (0–5, 6–8, 9–12, 13–15, 16+) → výchozí šablona pravidel, citlivost 1–5, kategorie povolené/zakázané, YouTube režim (`ALLOWLIST_ONLY` / `ALLOW_WITH_APPROVAL` / `FILTERED`), časová okna a denní limity.
- **Přísný režim:** jedním tlačítkem (dashboard / PIN na zařízení) → přepne profil na `ALLOWLIST_ONLY`, vypne nové schvalování mimo rodiče, vynutí safe-search; platí okamžitě (push + při příštím spojení).
- **Schvalování:** dítě na zařízení odešle žádost (video/kanál/web) → Hub → push rodiči → *schválit jednou / trvale / zamítnout*. Offline: žádost čeká ve frontě.
- **Časové limity:** denní součet, časová okna (škola/noc), pauza „teď“; vynucení: Android (UsageStats + overlay / Device Owner), desktop (zamčení relace/odhlášení), TV (jen v našem přehrávači).
- **Ochrana proti manipulaci:** změny pravidel vyžadují (a) PIN na zařízení nebo (b) přihlášeného rodiče v Dashboardu; agent detekuje vypnutí VPN/služby/změnu času (anti-clock-tamper přes monotónní čas) a hlásí „ochrana nefunguje“.

---

## 9. Dashboard (M4)

- Web (PWA) servírovaný Hubem; responzivní (mobil/tablet/desktop).
- Obrazovky: Přehled · Zařízení · Profily · Pravidla (blacklist/whitelist, kanály, videa) · Schvalování · Historie blokací · Statistiky · Aktualizace · Nastavení · Zdraví/alarmy.
- Technologie: **SvelteKit nebo React + Vite** (statický build vložený do binárky Hubu), grafy bez těžkých knihoven.
- **Vizuální identita:** grafit `#14161B`/`#1C1F26`, fialová `#8B5CF6` (akcent/akce), fosforová zelená `#39FF88` (stav „chráněno“, sparingly), měď `#B87333` a zlato `#D4AF37` (zvýraznění/titulky, ikony odznaků). Typografie: Inter / JetBrains Mono (open licence). Animace: pouze transform/opacity ≤200 ms, respektovat `prefers-reduced-motion`. Kontrast WCAG AA.

---

## 10. Datové modely

### 10.1 Databáze (SQLite, WAL; Hub plná, agent podmnožina; citlivá pole šifrována SQLCipherem nebo aplikačně)

```sql
-- Domácnost a lidé
CREATE TABLE household (id TEXT PRIMARY KEY, name TEXT, created_at INTEGER, schema_version INTEGER);
CREATE TABLE parent (id TEXT PRIMARY KEY, household_id TEXT REFERENCES household(id),
  display_name TEXT, auth_kind TEXT,         -- password|passkey
  secret_hash BLOB, totp_secret_enc BLOB, created_at INTEGER);
CREATE TABLE child_profile (id TEXT PRIMARY KEY, household_id TEXT, display_name TEXT,
  birth_year INTEGER, age_band TEXT, sensitivity INTEGER CHECK(sensitivity BETWEEN 1 AND 5),
  youtube_mode TEXT, strict_mode INTEGER DEFAULT 0, created_at INTEGER);

-- Zařízení
CREATE TABLE device (id TEXT PRIMARY KEY, household_id TEXT, profile_id TEXT,
  name TEXT, platform TEXT,                  -- android|androidtv|windows|linux|tizen|webos
  capability_json TEXT, public_key BLOB, os_version TEXT, agent_version TEXT,
  managed INTEGER DEFAULT 0,                 -- Device Owner / non-admin account
  last_seen INTEGER, protection_state TEXT,  -- ok|degraded|off|unknown
  created_at INTEGER);
CREATE TABLE pairing_token (token_hash BLOB PRIMARY KEY, household_id TEXT,
  expires_at INTEGER, used INTEGER DEFAULT 0);

-- Pravidla
CREATE TABLE rule (id TEXT PRIMARY KEY, scope_kind TEXT,  -- household|profile|device
  scope_id TEXT, kind TEXT,                  -- domain|channel|video|app|category
  value TEXT, action TEXT,                   -- allow|block|ask
  source TEXT,                               -- parent|system|import
  created_by TEXT, created_at INTEGER, expires_at INTEGER);
CREATE INDEX rule_lookup ON rule(scope_kind, scope_id, kind, value);
CREATE TABLE schedule (id TEXT PRIMARY KEY, profile_id TEXT, dow_mask INTEGER,
  start_min INTEGER, end_min INTEGER, kind TEXT);   -- allowed_window|bedtime
CREATE TABLE time_limit (id TEXT PRIMARY KEY, profile_id TEXT, device_id TEXT,
  daily_minutes INTEGER, app_scope TEXT);
CREATE TABLE app_rule (id TEXT PRIMARY KEY, profile_id TEXT, package_id TEXT, action TEXT, limit_minutes INTEGER);

-- Blocklisty
CREATE TABLE blocklist_source (id TEXT PRIMARY KEY, name TEXT, url TEXT, category TEXT,
  license TEXT, enabled INTEGER, sig_pubkey BLOB);
CREATE TABLE blocklist_version (source_id TEXT, version TEXT, sha256 BLOB, entries INTEGER,
  applied_at INTEGER, PRIMARY KEY(source_id, version));

-- Obsah a klasifikace
CREATE TABLE media_item (id TEXT PRIMARY KEY,   -- např. yt:VIDEOID
  platform TEXT, channel_id TEXT, title TEXT, description_trunc TEXT, lang TEXT,
  made_for_kids INTEGER, fetched_at INTEGER, expires_at INTEGER);  -- expires: podmínky API
CREATE TABLE channel (id TEXT PRIMARY KEY, platform TEXT, title TEXT, reputation REAL,
  first_seen INTEGER, fetched_at INTEGER);
CREATE TABLE classification (id INTEGER PRIMARY KEY, media_id TEXT, verdict TEXT,
  confidence REAL, scores_json TEXT, reasons_json TEXT, model_version TEXT,
  inputs_mask INTEGER, created_at INTEGER);
CREATE TABLE approval_request (id TEXT PRIMARY KEY, profile_id TEXT, device_id TEXT,
  media_id TEXT, kind TEXT, status TEXT,          -- pending|approved_once|approved|denied
  requested_at INTEGER, decided_at INTEGER, decided_by TEXT);

-- Události a statistiky (minimalizace: výchozí jen agregáty)
CREATE TABLE stat_hourly (device_id TEXT, hour INTEGER, category TEXT,
  blocked INTEGER, allowed INTEGER, PRIMARY KEY(device_id, hour, category));
CREATE TABLE block_event (id INTEGER PRIMARY KEY, device_id TEXT, ts INTEGER,
  kind TEXT, subject TEXT, reason TEXT);          -- retence 30 dní (nastavitelné), volitelné
CREATE TABLE alert (id INTEGER PRIMARY KEY, device_id TEXT, ts INTEGER, kind TEXT, resolved INTEGER);
CREATE TABLE audit_log (id INTEGER PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT, detail TEXT, prev_hash BLOB, hash BLOB); -- hash-chain
CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT);
```

### 10.2 Retence a soukromí dat
Ve výchozím stavu: jen agregáty (`stat_hourly`); `block_event` zapnout volitelně per profil; retence 30 dní; tlačítko „smazat vše“ (zařízení / profil / domácnost) včetně záloh a exportu JSON. Obsah videí, zvuk ani snímky se **nikdy** neukládají.

---

## 11. API (Hub, REST/JSON přes HTTPS, verze `/v1`)

| Skupina | Endpoint | Účel |
|---|---|---|
| Párování | `POST /v1/pairing/start` (rodič) · `POST /v1/pairing/complete` (zařízení, token + veřejný klíč) | QR párování |
| Sync | `GET /v1/devices/{id}/policy?since=rev` · `POST /v1/devices/{id}/stats` · `POST /v1/devices/{id}/heartbeat` | pull politiky, batch statistiky, životní signál |
| Schvalování | `POST /v1/approvals` (dítě) · `GET /v1/approvals?status=pending` · `POST /v1/approvals/{id}/decision` (rodič) | fronta |
| Pravidla | `GET/POST/DELETE /v1/rules` | blacklist/whitelist |
| Profily | `GET/POST/PATCH /v1/profiles` · `POST /v1/profiles/{id}/strict` | profily, přísný režim |
| Zařízení | `GET /v1/devices` · `PATCH /v1/devices/{id}` · `DELETE /v1/devices/{id}` | správa |
| Klasifikace | `POST /v1/classify` (ID videa/kanálu; Hub stáhne metadata) · `GET /v1/classifications/{media}` | verdikt s důvody |
| YouTube | `GET /v1/youtube/channels/{id}` · `POST /v1/youtube/videos:batchGet` | cache API dat |
| Statistiky | `GET /v1/stats?device=&from=&to=` | grafy |
| Aktualizace | `GET /v1/updates/lists` · `POST /v1/updates/apply` | blocklisty/modely |
| Soukromí | `GET /v1/export` · `DELETE /v1/data?scope=` | export/mazání |
| Živě | `GET /v1/events` (SSE) | alarmy, žádosti |

- Auth zařízení: podepsané požadavky (Ed25519) + TLS; auth rodiče: relace (heslo + TOTP/passkey), CSRF ochrana, `SameSite=Strict`.
- Idempotentní PUT/POST s klíčem; politika verzována `rev` (monotónní) – agent aplikuje jen novější.
- OpenAPI schéma generované z kódu; kontrakt testy.

---

## 12. Bezpečnostní architektura

| Hrozba | Opatření |
|---|---|
| Odposlech/MITM mezi agentem a Hubem | TLS 1.3; pinning otisku Hubu předaný v párovacím QR; žádná důvěra v systémové CA pro tento kanál |
| Falešné zařízení | Jednorázový párovací token (krátká platnost, hash v DB); pak identita = Ed25519 klíč zařízení (v Android Keystore / TPM / souborový klíč 0600) |
| Dítě mění pravidla | PIN/Argon2id, omezení pokusů, pravidla podepsaná Hubem (agent odmítne nepodepsanou politiku) |
| Dítě vypne ochranu | Device Owner/ne-admin účet; heartbeat + alarm rodiči; fail-closed volba (při vypnutí DNS agenta síť blokovat) pro přísný profil |
| Podvržené aktualizace blocklistů | Podpis Ed25519 (minisign), manifest s verzí a hash, ochrana proti downgradu, atomická výměna, rollback |
| Podvržené aktualizace aplikace | Podepsané APK/binárky, reprodukovatelné buildy (cíl), SBOM, ověřování otisku v updateru |
| Krádež dat z Hubu | SQLCipher/šifrování citlivých polí, klíč odvozený z hesla správce/OS úložiště; zálohy šifrované |
| Dětské údaje vně | Žádné odesílání videí/zvuku/obrazu; metadata jen na YouTube API (z Hubu); telemetrie **vypnutá**; chybové zprávy bez PII |
| Zranitelnosti | `cargo audit`/Dependabot, fuzzing parseru DNS, statická analýza (Clippy, Android Lint), threat model STRIDE per modul, SAST v CI |
| Přístup z internetu | Hub výchozí jen LAN; vzdálený přístup přes WireGuard; rate limit, zákaz výchozích hesel |

**Soukromí:** minimalizace; transparentnost vůči dítěti (indikátor „ochrana aktivní“, u starších dětí seznam co rodič vidí); právo smazat; DPIA šablona v dokumentaci. Před vydáním právní kontrola.

---

## 13. Technologický stack (návrh)

| Vrstva | Volba | Důvod | Alternativa |
|---|---|---|---|
| Jádro (M0) | **Rust** (`hickory-proto`, `fst`, `ed25519-dalek`) | paměť, rychlost, jedno jádro pro všechny | Go |
| Hub | **Rust (axum) + SQLite (rusqlite/sqlx)**, ONNX Runtime (`ort`) | jeden binární soubor, nízká RAM na RPi | Python/FastAPI (rychlejší vývoj, těžší distribuce) |
| Dashboard | **SvelteKit/Vite PWA** | malý bundle, responzivní | React |
| Android | **Kotlin + Jetpack Compose**, Room/SQLite, WorkManager, VpnService, UniFFI na `fs-core` | standard | Flutter (omezení nízké úrovně) |
| Android TV | Kotlin + Compose for TV | sdílený kód s telefonem | – |
| Win/Linux agent | Rust démon/služba + tray UI (Tauri) | sdílí jádro | – |
| Tizen/webOS | TypeScript web app (sdílí UI přehrávače) | jediná možnost | – |
| ML offline trénink | Python (PyTorch/scikit-learn) → export ONNX | ekosystém | – |
| CI | GitHub Actions (zdarma pro veřejné repo) | již v projektu | – |
| Distribuce | GitHub Releases, F-Droid, balíčky deb/msi | zdarma | Play (placeno) |

---

## 14. Struktura repozitáře

**Doporučení:** nový samostatný repozitář. Současný repozitář `arstl` je jiný projekt (Android Remote Control & Security Testing Lab) – míchání by zhoršilo licence, CI i bezpečnostní hranice. Prozatím uloženo v podsložce `familyshield/`.

```
familyshield/
├─ docs/                  # analýza, ADR, threat model, DPIA
├─ core/                  # M0 fs-core (Rust) + testy + fuzz
├─ adblock/               # M1 (formáty listů, updater, tooling)
├─ hub/                   # M3 (axum, migrace, DNS server, ML runner)
├─ dashboard/             # M4 (SvelteKit)
├─ agents/
│  ├─ android/            # M5 (+ androidtv modul)
│  ├─ desktop/            # M6 (win/linux)
│  └─ tv-web/             # M8/M10 (tizen, webos, sdílený přehrávač)
├─ guard/
│  ├─ youtube/            # M7
│  └─ kids/               # M9 (modely, eval, dataset tooling)
├─ ml/                    # trénink, evaluace, datasety (Python)
├─ tools/                 # signing, release, list builder
├─ testdata/              # kurátorované sady (pohádky, doménové sady)
└─ .github/workflows/
```

---

## 15. Rizika a nákladová místa

| Riziko | Dopad | Pravděpodobnost | Mitigace |
|---|---|---|---|
| Změny politik Google Play/YouTube | vysoký | střední | distribuce mimo Play, sledování podmínek, oddělený modul |
| Klasifikátor má nízkou kvalitu | vysoký | vysoká | allowlist-first, schvalování, měření na testovací sadě, „experimentální“ štítek |
| Výrobci TV omezí sideload/dev režim | střední | střední | primárně DNS z Hubu, TV aplikace volitelná |
| Dítě obejde ochranu | vysoký | vysoká (bez Device Owner) | Device Owner, alarmy, upřímná dokumentace |
| Falešné blokování legitimního obsahu | střední | střední | whitelisty, tolerantní výchozí práh, rychlé odblokování rodičem |
| Spotřeba baterie VPN | střední | nízká–střední | pouze DNS routing, žádné plné skenování, měření |
| Rozsah projektu | vysoký | vysoká | etapy s ukončovacími kritérii, MVP bez TV |
| Licence blocklistů/modelů | střední | střední | audit licencí před zabalením, stahování od zdroje |
| Právní/GDPR | střední | nízká–střední | minimalizace, právní revize |
| Nákladová místa | – | – | **Google Play ($ jednorázově), Apple Developer (ročně), podepisování ovladačů Windows, případný hosting mimo domov, vlastní doména** – vše **vyžaduje schválení** |

---

## 16. Testovací strategie

- **Jednotkové testy** (`fs-core`): matcher, parsování DNS, pravidla, podpisy; property-based testy; **fuzzing** DNS parseru.
- **Kontraktní testy** API (OpenAPI), migrace DB (nahoru/dolů), simulace offline synchronizace (konflikty `rev`).
- **Android:** instrumentační testy VPN (emulátor + fyzický telefon), test baterie/RAM (Perfetto/Battery Historian), test restartu a „always-on“ chování.
- **Desktop:** integrační testy ve VM (Win 10/11, Ubuntu LTS).
- **TV:** ruční matice na reálných zařízeních (min. 1× Android TV, Tizen emulátor/zařízení, webOS simulátor/zařízení).
- **Klasifikace:** kurátorované sady (pohádky = musí projít; rizikový obsah = musí být zachycen), reportování precision/recall, regresní brána v CI (build selže při zhoršení).
- **Bezpečnost:** model hrozeb, SAST, `cargo audit`, penetrační scénáře (dítě se snaží obejít: změna DNS, DoH, VPN off, změna času, odinstalace).
- **Výkon:** latence DNS < 5 ms při cache hit; paměť jádra < 50 MB s 1 M domén **[Odhad – cílová hodnota]**.
- **Definice dokončení funkce:** implementace + testy zelené + dokumentace + bezpečnostní kontrola + ověření na cílové platformě. Bez toho se funkce neoznačí za hotovou.

---

## 17. Odhad náročnosti a etapy

Odhad v osoboměsících (OM), 1 zkušený vývojář + AI asistence. **[Odhad – ±40 %]**

| Etapa | Obsah | OM | Ukončovací kritérium |
|---|---|---|---|
| **E0 Základy** | repo, CI, ADR, podepisování, `fs-core` v1 (DNS+matcher), ověření prototypem: Android VPN DNS, Tizen/webOS DNS-only | 1,5 | prototypy měří RAM/baterii; rozhodnutí go/no-go pro TV |
| **E1 Hub + AdBlock + Desktop** | Hub, DB, API, updater, Win/Linux agent, základ dashboardu | 4 | domácnost se 2 PC filtruje offline i online; statistiky v dashboardu |
| **E2 Android** | VPN agent, profil, PIN, limity, Device Owner režim, párování | 3 | 48h test na reálném telefonu, spotřeba v mezích, anti-tamper testy |
| **E3 Family Protection** | schvalování, přísný režim, historie, alarmy, push | 2 | scénáře dítě/rodič end-to-end |
| **E4 YouTube Guard + Safe Player** | API integrace, allow/deny, fronta, přehrávač PWA, Android | 2,5 | schválené video přehráno, neschválené blokováno; soulad s podmínkami ověřen |
| **E5 Kids Content Guard v1** | text+kanál, sady, kalibrace, citlivost | 3 | cíle metrik z §6.4 na testovací sadě |
| **E6 TV** | Android TV UI, Tizen/webOS player, DNS návody | 3 | funguje na ≥1 reálném zařízení každé platformy |
| **E7 Audio/obraz (jen lokální obsah)** | YAMNet, CNN, vlastní knihovna | 2 | evaluace na sadě; odděleno od YouTube |
| **E8 Zpevnění a vydání** | audit, pen test, dokumentace, DPIA, instalátory | 2 | bezpečnostní kontrola bez kritických nálezů |
| **Celkem** | | **~23 OM (≈ 18–24 měsíců při 1 vývojáři)** | |

**MVP:** E0 + E1 + E2 + E3 ≈ 10,5 OM.

---

## 18. Rozhodnutí vyžadující tvé schválení

1. **Jádro v Rustu** (doporučeno) vs. Go.
2. **Nový samostatný repozitář** (doporučeno) vs. podsložka tohoto.
3. **Přístup „allowlist-first“ pro mladší děti** a klasifikace jako pomocná vrstva (doporučeno).
4. **Accessibility Service pro YouTube aplikaci:** nepovinný, vypnutý výchozí (doporučeno) vs. vůbec ne.
5. **Distribuce:** F-Droid + GitHub (zdarma, doporučeno); Google Play (placeno) odložit.
6. **Oddělení „YouTube metadata“ od „lokální analýzy obrazu/zvuku“** podle §0.3 a §5.3.
7. **Pořadí etap:** MVP bez TV; TV po E6 podle výsledku prototypu v E0.
8. **Definice „Ding Ding Ding Doom“:** potřebuji od tebe 5–10 konkrétních příkladů (název/kanál), jinak zůstane jako kategorie řízená rodičem.
9. **Věkové pásmo cílových dětí** (ovlivňuje výchozí prahy).
10. **Zdroje blocklistů** – schválit seznam kandidátů z §7.2 po ověření licencí.

*Po schválení pokračuje E0. Do té doby se nic neimplementuje.*

---

# Dodatek A – Cílové platformy Samsung TV + Android, YouTube Shorts

Zadání doplněno: cílová zařízení jsou **Samsung Smart TV (Tizen) a Android telefon/tablet**; Windows/Linux/LG/Android TV zůstávají v architektuře, ale v prioritě klesají. Důvod změny pořadí etap: E6 (TV) se zužuje na Tizen a posouvá před E5.

## A1. Zásadní konflikt na Samsung TV [Jisté]

Oficiální aplikace YouTube i náš přehrávač (IFrame API) používají **stejné domény** (`youtube.com`, `googlevideo.com`, `ytimg.com`). DNS proto nemůže zablokovat oficiální aplikaci a zároveň povolit náš přehrávač. Dvě cesty:

| Varianta | Jak | Důsledek |
|---|---|---|
| **A (doporučená)** | Oficiální YouTube aplikaci na TV zamknout/skrýt vestavěným zámkem aplikací a rodičovským PINem Samsungu (existenci a přesné chování ověřit na konkrétním modelu **[Pravděpodobné]**); dítě má k YouTube jen **FamilyShield Player** | Plná kontrola včetně Shorts; reklamy YouTube se přehrají (nelze legálně potlačit) |
| B | Oficiální aplikace zůstane povolená | Na TV nelze blokovat jednotlivá videa/Shorts ani řídit doporučené; zbývá čas/PIN a DNS pro trackery |

Totéž platí pro TV prohlížeč: zablokovat nebo zamknout PINem, jinak otevře youtube.com.

## A2. Shorts – co je možné

URL `youtube.com/shorts/<ID>` obsahuje ID videa. Z toho plyne [Jisté]:
- **Shorts je pro API běžné video** (`videos.list` podle ID). Samostatné pole „je Short“ oficiální API nemá **[Pravděpodobné]**; detekce = délka ≤ 3 min + svislý formát/tag `#shorts` v názvu/popisu + chování kanálu (heuristika, ne jistota).
- **DNS neodliší Shorts od ostatních videí.** Blokování Shorts na úrovni sítě neexistuje.
- **Ve vlastním přehrávači** Shorts přehrát lze (embed `youtube.com/embed/<ID>`), ale pouze jako normální schválené video; nenabízíme nekonečný svislý feed ani autoplay dalšího videa. Tím se odstraňuje samotný mechanismus, na kterém brainrot stojí.
- **V oficiální Android aplikaci** Shorts z aplikace odstranit nelze. Jediné možnosti: (1) aplikaci nahradit naším přehrávačem; (2) volitelná Accessibility Service, která rozpozná obrazovku Shorts a vrátí uživatele zpět (křehké vůči aktualizacím YouTube, citlivé na soukromí, jen sideload/F-Droid, ve výchozím stavu vypnuto).

### Nové pravidlo profilu `shorts_policy`
`block` (výchozí do 12 let) · `approved_only` · `allow_filtered`. Pravidla kanálu mohou schválit kanál **včetně nebo bez** Shorts. Krátká videa dostávají v klasifikaci vyšší prior pro `brainrot`/`ai_slop` (opakující se šablony názvů, počet nahrání za den, syntetické označení pokud ho API poskytne).

### Použití odkazu, který jsi poslal
- **Dashboard:** vložit URL → Hub vytáhne ID → načte metadata → verdikt + důvody → tlačítko *Zakázat video / Zakázat kanál / Schválit*.
- **Android:** cíl sdílení „Požádat o schválení“ v sdílecím menu; dítě pošle video z oficiální aplikace do FamilyShield bez Accessibility, rodič dostane žádost.
- Obsah tohoto konkrétního videa nevidím a nemohu ho klasifikovat: moje prostředí nemá přístup na youtube.com ani klíč k API. Klasifikace proběhne až v hotovém produktu.

## A3. Pokrytí zadání – Samsung TV + Android (nic nevynecháno, hranice uvedeny)

| Požadavek | Android tel./tablet | Samsung TV |
|---|---|---|
| Reklamy v aplikacích/hrách | DNS VPN; first-party reklamy projdou | DNS na Hubu (síť); first-party projdou |
| Reklamy na webu | DNS + doporučený prohlížeč s uBlock Origin (Firefox) | DNS; prohlížeč TV zamknout |
| Trackery a škodlivé domény | ● | ● přes Hub DNS |
| Reklamy v YouTube | ○ (nelze); přehrávač je zobrazí | ○ |
| Shorts/brainrot | Varianta A: oficiální app zablokovat Device Ownerem, přehrávač; Varianta B (teenager): sdílení + volitelná Accessibility | Varianta A (A1) |
| Klasifikace videí | Hub: metadata + náhled; lokální soubory i audio/obraz | totéž |
| Allow/deny kanály a videa | ● v přehrávači | ● v přehrávači |
| Schvalování | ● push + sdílení | ● na TV QR kód / žádost v přehrávači |
| PIN, profily, věk | ● | ◐ jen uvnitř přehrávače + PIN TV |
| Časové limity | ● | ◐ jen v přehrávači (limit pro aplikaci Samsungu nelze) |
| Přísný režim | ● okamžitě | ● okamžitě v přehrávači + DNS profil |
| Ochrana proti vypnutí dítětem | Device Owner ● / jinak alarm | ◐ dítě může změnit DNS v nastavení TV → zamknout PINem TV, hlídat dotazy z IP TV, alarm při výpadku |
| Historie blokací | ● | ● (z přehrávače a DNS) |

**Zbytková rizika, která zůstanou i v nejlepším provedení:** reklamy uvnitř videí, zařízení bez zámku nastavení, dítě s přístupem k jinému zařízení, mobilní data (VPN agent je kryje, TV ne).

## A4. Technická specifika, která je nutné ověřit v E0
1. Tizen: instalace vlastní aplikace (dev režim vs. Seller Office), platnost certifikátu, chování přehrávání embed videí na konkrétním modelu TV.
2. Zámek aplikací a rodičovský PIN na konkrétním modelu Samsungu.
3. YouTube IFrame v Android WebView: aktuální požadavky na hlavičky/referer a omezení embedu (chyby přehrání u některých videí).
4. Podmínky YouTube API Services (cache metadat, náhledy, zákazy).
5. Device Owner provisioning na reálném telefonu dítěte (nutný reset nebo QR při prvním spuštění).

---

# Dodatek B – FamilyShield Player jako jádro produktu (vlastní klient YouTube)

Návrh vlastníka: aplikace, která přehrává videa z YouTube, umožňuje filtrovat nekvalitní obsah a doporučuje jen videa podobná těm, která uživatel pustil. **Přijato jako hlavní směr; modul M8 se povyšuje na první dodávanou funkci.**

## B1. Co je legální a technicky možné [Pravděpodobné – ověřit v E0]
| Funkce | Zdroj | Poznámka |
|---|---|---|
| Přehrávání | IFrame Player API (embed) | reklamy se zobrazí; videa s vypnutým embedem nepůjdou; Shorts jako běžné video |
| Metadata, kanály, seznam nahrávek kanálu | Data API v3: `videos.list`, `channels.list`, `playlistItems.list` (≈1 jednotka, dávky po 50 ID) | levné |
| Vyhledávání | `search.list` (≈100 jednotek) | při kvótě ~10 000/den cca 90 hledání denně; výsledky cachovat |
| „Související videa od YouTube“ | **nedostupné** (`relatedToVideoId` bylo z API odstraněno **[Pravděpodobné]**) | doporučování stavíme sami |
| Scraping (NewPipe/FreeTube styl), stahování, obcházení reklam | – | porušuje podmínky, **nepoužijeme** |

## B2. Doporučovací algoritmus („jen to, co se podobá tomu, co pouštím“)
```
Historie přehrání + hodnocení rodiče/uživatele (lokálně v Hubu)
        │
Generování kandidátů (uzavřený svět):
   • nová videa z kanálů, které uživatel přehrál nebo schválil
   • videa z „příbuzných“ kanálů (stejná témata/jazyk, ručně potvrzené)
   • volitelně výsledky hledání, které uživatel spustí sám
        │
Brána kvality (PŘED podobností!):  M9 verdikt ∈ {SAFE, UNKNOWN→fronta} + blacklist + shorts_policy
        │
Řazení: podobnost metadat (embedding názvu/popisu/tagů/kanálu) × dokoukáno (%) × explicitní „líbí/nelíbí“
        │
Omezení: strop na 1 kanál/hodinu, minimální podíl nového, vyloučení nedávno viděného
        │
Feed (bez nekonečného scrollu, bez autoplaye cizího videa)
```
Rizika návrhu a opatření:
- **Zesilovací smyčka:** jedno pustěné nekvalitní video by zvýšilo podobné. Proto brána kvality předchází řazení, „nelíbí“ má vyšší váhu než „přehráno“ a rodič vidí důvod doporučení („podobné videu X“).
- **Filtrační bublina:** vynucený malý podíl nových, ale prověřených kanálů; rodič může kanály přidat.
- **Subjektivní „kvalita“:** definována nastavitelnými signály (kategorie z §6, délka, frekvence nahrávání kanálu, opakující se šablony názvů, syntetické označení pokud ho API poskytne), ne jedním číslem.

## B3. Dopad na plán
- Player (PWA) běží na Androidu i Samsung TV (Tizen web app) z jednoho kódu → **první použitelný výsledek dříve než DNS agent**.
- Nové pořadí MVP: E0 prototypy (Tizen přehrávání, Android WebView, kvóta API) → Hub (DB, API, cache API) → Player + feed + blacklist/whitelist → klasifikace v1 → teprve poté VPN/DNS agent a Device Owner.
- Aby měl Player smysl, musí dítě ztratit přístup k oficiální aplikaci (viz A1). Bez toho zůstává jen volitelným doplňkem.

---

# Dodatek C – Označení „pro děti“ není signál bezpečí

Vlastník projektu potvrdil, že jeho tři referenční videa jsou nevhodná pro děti, i když jsou na YouTube označená jako dětský obsah (`status.madeForKids`). Označuje ho uploader a YouTube ho nezaručuje, takže se mu nedá věřit. Navazuje na kategorii `impersonates_kids_show` z §6.3.

**Závazná pravidla návrhu:**
1. `madeForKids`, kategorie „Family“ a podobné štítky **nikdy nezvyšují skóre bezpečnosti ani nesnižují přísnost**. Pole se ukládá jen pro zobrazení a jako *rizikový příznak*: dětský štítek u neschváleného kanálu s podezřelým obsahem zvyšuje prior pro `impersonates_kids_show`, protože právě takový obsah cílí na děti.
2. Neschválený kanál s dětským štítkem se nikdy nepřehraje automaticky. Výchozí je `AskParent`. Jediné automatické přehrání je schválený kanál (§8) nebo klasifikace `Safe` získaná z více signálů, nikoli ze štítku.
3. Nejspolehlivější ochranou zůstává allowlist schválených kanálů. Klasifikátor jen řadí neznámé do fronty ke schválení.
4. Dashboard u každého videa zobrazí, že štítek „pro děti“ je jen informace od uploadera.
5. U zakázaného videa nabídne tlačítko „Nahlásit YouTube“ (odkaz na oficiální nahlášení nevhodného obsahu pro děti). Nic neobcházíme, jen využíváme oficiální nástroj.

**Vyhodnocení:** tři referenční videa slouží jako negativní příklady typu „označeno pro děti, ale nevhodné“ a po doplnění důvodů do evaluační sady (E5) musí klasifikátor takové případy zachytit.

---

# Dodatek D – Blokované kanály a hledání podobných

Vlastník označil kanály **vanimani, mobyrhimes, chris Kids Show, SquareWheels TV** a „podobné“ (`testdata/blocked_channel_names.yaml`). Obsah jsem neověřil.

- **Blokování podle názvu je slabé** (název lze změnit nebo napodobit, může se shodovat s nevinným kanálem), proto jde o záložní pravidlo. Schválený kanál (podle ID) jím blokován není. Po připojení YouTube API se názvy převedou na ID kanálů a blokuje se podle ID.
- **„Podobné kanály“** se hledají podobností, ne klíčovými slovy: embedding názvu, popisu a titulků posledních videí vůči středu seed kanálů + chování (počet nahrání za den, opakující se šablony názvů, syntetické označení, dětský štítek u neověřeného kanálu). Výsledek je `Suspicious` → fronta ke schválení; **automaticky se neblokuje**, aby nepadly nevinné dětské kanály. Přesnost se změří až na vlastní testovací sadě (E5) a dosud neexistuje.
