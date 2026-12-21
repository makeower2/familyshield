# FamilyShield Player (prototyp)

Webový přehrávač schválených videí z YouTube (IFrame API). Rozhodování o přehrání běží ve sdíleném WASM jádře `fs-core`.

Spuštění: `python3 -m http.server 8000` v této složce a otevřít `http://localhost:8000/` (PIN používá WebCrypto, vyžaduje `localhost` nebo HTTPS).
Přebuildování jádra: `./build.sh`. Test: `NODE_PATH=$(npm root -g) node tests/e2e.js` (mock metadata).

## Režim s Hubem
Hub drží pravidla mimo zařízení. Zařízení má jen **token zařízení** (čte pravidla, žádá o schválení, hlásí historii) a změnit je nemůže; rodič se přihlašuje **rodičovským tokenem** (jen v dané záložce). Pravidla se ukládají do cache; bez Hubu platí poslední uložená, a bez uložené kopie se nic automaticky nepřehraje.
Spuštění: `cd hub && FS_YOUTUBE_API_KEY=... cargo run -- --cors-origin http://localhost:8000` (pro HTTPS přidej `--tls-self-signed --tls-san <IP nebo název>`), v přehrávači `#/hub` → adresa Hubu + token z výpisu Hubu → Nastavení → Spárovat toto zařízení.
Test: `cd hub && cargo build && cd ../player && NODE_PATH=$(npm root -g) node tests/e2e-hub.js`.

## Co je ověřeno
- Politika (schválené/zakázané kanály a videa, Shorts, název kanálu, štítek „pro děti“ nikdy neznamená povolení) – testy v `core/`, `core-wasm/` a E2E přes skutečný prohlížeč a WASM.

## Co NENÍ ověřeno / chybí
- Skutečné přehrávání z YouTube (sandbox nemá přístup na youtube.com), Tizen a Android WebView.
- Dotazy na YouTube Data API s reálným klíčem: videa a nahrávky kanálu ověřeny proti živému API, ale přes lokální relay (`FS_YOUTUBE_BASE`); `ureq` v sandboxu s proxy samo nefunguje a přímé HTTPS spojení Hubu k YouTube ověřeno není.
- Klasifikace obsahu (verdikt je zatím vždy „neznámý“), doporučování, Hub.
- Vynucení: v lokálním režimu (bez Hubu) je stav v localStorage a dítě ho může změnit. V režimu s Hubem dítě pravidla změnit nemůže, ale může smazat konfiguraci Hubu v prohlížeči (pak běží lokální režim) – skutečná ochrana vyžaduje zamčené zařízení (Device Owner / kiosk).
- Samopodepsaný certifikát Hubu prohlížeče ve výchozím stavu nedůvěřují: každé zařízení ho musí jednou ručně potvrdit (TV prohlížeče to nemusí umožnit). Použij vlastní CA / certifikát pro doménu v domácí síti (`--tls-cert`, `--tls-key`) nebo VPN.
- Klíč YouTube API patří Hubu (`FS_YOUTUBE_API_KEY`); zařízení v režimu s Hubem ho nikdy nedostane. Hub omezuje počet požadavků (výchozí 120/min na token), dotazy na YouTube (60/hod na token, jen cache miss) i celkový denní rozpočet (3000 volání); konfigurace `FS_LIMIT_REQ_PER_MIN`, `FS_LIMIT_YT_PER_TOKEN_HOUR`, `FS_LIMIT_YT_GLOBAL_DAY`. Čítače jsou v paměti a po restartu Hubu se nulují.
- Klíč API je v prototypu v prohlížeči; v produkci patří jen na Hub.

## Zablokovat i podobná videa (Hub)
Rodič při zákazu videa (Žádosti → „Zakázat video…“, nebo Pravidla → „Zakázat video a podobná…“) vybere, co zablokovat navíc: celý kanál, štítky videa, slova z názvu, celou kategorii a/nebo „automaticky“ (štítky se uloží jako měkké; video se zablokuje, když sdílí aspoň N z nich, N = Nastavení, výchozí 3, 0 = vypnuto). Pravidlo štítek/slovo/kategorie blokuje i na schváleném kanálu; jen výslovné schválení konkrétního videa je přebije. Hub bere metadata (název, štítky, kategorie) sám ze své cache, zařízení je nemůže zamlčet; když je nezíská a pravidla podobnosti existují, video se nepřehraje automaticky (zeptá se rodiče).
Omezení: je to heuristika z metadat YouTube. Mnoho videí štítky nemá, název může být zavádějící a kategorie je hrubá, takže nějaké podobné video projde a nevinné může být zablokováno. Slovo v názvu se hledá jako celé slovo (bez diakritiky a velikosti písmen). Posuzování AI (Claude) zatím neexistuje.


## Aplikace (co umí)
Domů s doporučením, vyhledávání (pole nahoře; vložený odkaz na YouTube také funguje), detail videa s integrovaným přehráváním (oficiální YouTube IFrame Player), „Další videa“ a automatické pustení dalšího po konci (5 s odpočet, jde zrušit), stránky kanálů, seznamy oblíbených (♥, vlastní seznamy), historie sledování, doporučování a dětský režim.

**Doporučování** je vlastní (YouTube „související videa“ už API nenabízí): schválené kanály + stejný kanál + štítky/název sledovaného videa + oblíbená témata z historie + populární. Každý kandidát pak projde politikou FamilyShield, takže zakázané a podobná videa se nezobrazí.

**Dětský režim** (výchozí zapnutý): přehraje se jen to, co politika výslovně pustí; neznámé video nabídne „Požádat o schválení“. Rodič ho vypne v Rodič → Nastavení; zakázané zůstává zakázané i bez něj. Automatické hodnocení (`auto_verdict` v jádře) označí podle názvu a štítků explicitní obsah jako nevhodný a pochybný (horror, drogy…) jako „ptát se rodiče“; nikdy nic neoznačí jako bezpečné.

**Seznamy, historie a režim** jsou uložené v zařízení (localStorage), ne v Hubu.

## Testy
- `tests/e2e-app.js`: celá aplikace proti skutečnému Hubu; YouTube = mock Data API a maketa IFrame API (ověřuje logiku aplikace, ne skutečné přehrání).
- `tests/e2e-real-youtube.js`: skutečný YouTube přehrávač v aplikaci (potřebuje internet); ověřuje stav „hraje“ a běžící čas.
- `tests/e2e-hub.js`, `tests/e2e.js`: pravidla, párování, schvalování, blokace podobných.

## Hledání
Zařízení se ptá Hubu (`GET /v1/youtube/search`, YouTube `safeSearch=strict`, jen přehratelná videa). Další endpointy: `/v1/youtube/popular`, `/v1/youtube/channel`. Jedno hledání stojí 100 jednotek denní kvóty YouTube; Hub proto má vlastní rozpočet (`FS_LIMIT_SEARCH_PER_TOKEN_HOUR`=20, `FS_LIMIT_SEARCH_GLOBAL_DAY`=90) a stejné dotazy drží hodinu v cache.
