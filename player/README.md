# FamilyShield Player (prototyp)

Webový přehrávač schválených videí z YouTube (IFrame API). Rozhodování o přehrání běží ve sdíleném WASM jádře `fs-core`.

Spuštění: `python3 -m http.server 8000` v této složce a otevřít `http://localhost:8000/` (PIN používá WebCrypto, vyžaduje `localhost` nebo HTTPS).
Přebuildování jádra: `./build.sh`. Test: `NODE_PATH=$(npm root -g) node tests/e2e.js` (mock metadata).

## Co je ověřeno
- Politika (schválené/zakázané kanály a videa, Shorts, název kanálu, štítek „pro děti“ nikdy neznamená povolení) – testy v `core/`, `core-wasm/` a E2E přes skutečný prohlížeč a WASM.

## Co NENÍ ověřeno / chybí
- Skutečné přehrávání z YouTube (sandbox nemá přístup na youtube.com), Tizen a Android WebView.
- Dotazy na YouTube Data API s reálným klíčem (kód je, ale nevyzkoušen proti živému API).
- Klasifikace obsahu (verdikt je zatím vždy „neznámý“), doporučování, Hub.
- Vynucení: stav je v localStorage zařízení, dítě s přístupem k prohlížeči ho může změnit. PIN (PBKDF2) chrání jen rozhraní.
- Klíč API je v prototypu v prohlížeči; v produkci patří jen na Hub.
