# FamilyShield Player (prototyp)

Webový přehrávač schválených videí z YouTube (IFrame API). Rozhodování o přehrání běží ve sdíleném WASM jádře `fs-core`.

Spuštění: `python3 -m http.server 8000` v této složce a otevřít `http://localhost:8000/` (PIN používá WebCrypto, vyžaduje `localhost` nebo HTTPS).
Přebuildování jádra: `./build.sh`. Test: `NODE_PATH=$(npm root -g) node tests/e2e.js` (mock metadata).

## Režim s Hubem
Hub drží pravidla mimo zařízení. Zařízení má jen **token zařízení** (čte pravidla, žádá o schválení, hlásí historii) a změnit je nemůže; rodič se přihlašuje **rodičovským tokenem** (jen v dané záložce). Pravidla se ukládají do cache; bez Hubu platí poslední uložená, a bez uložené kopie se nic automaticky nepřehraje.
Spuštění: `cd hub && cargo run -- --cors-origin http://localhost:8000`, v přehrávači `#/hub` → adresa Hubu + token z výpisu Hubu → Nastavení → Spárovat toto zařízení.
Test: `cd hub && cargo build && cd ../player && NODE_PATH=$(npm root -g) node tests/e2e-hub.js`.

## Co je ověřeno
- Politika (schválené/zakázané kanály a videa, Shorts, název kanálu, štítek „pro děti“ nikdy neznamená povolení) – testy v `core/`, `core-wasm/` a E2E přes skutečný prohlížeč a WASM.

## Co NENÍ ověřeno / chybí
- Skutečné přehrávání z YouTube (sandbox nemá přístup na youtube.com), Tizen a Android WebView.
- Dotazy na YouTube Data API s reálným klíčem (kód je, ale nevyzkoušen proti živému API).
- Klasifikace obsahu (verdikt je zatím vždy „neznámý“), doporučování, Hub.
- Vynucení: v lokálním režimu (bez Hubu) je stav v localStorage a dítě ho může změnit. V režimu s Hubem dítě pravidla změnit nemůže, ale může smazat konfiguraci Hubu v prohlížeči (pak běží lokální režim) – skutečná ochrana vyžaduje zamčené zařízení (Device Owner / kiosk).
- Hub zatím bez TLS; klíč YouTube API je stále v prohlížeči zařízení.
- Klíč API je v prototypu v prohlížeči; v produkci patří jen na Hub.
