# FamilyShield – panel rodiče

Statická stránka (bez buildu) nad Hubem. Přihlašuje se **rodičovským tokenem** (jen v `sessionStorage` dané záložky); klíč YouTube API v prohlížeči nikdy není.

Spuštění: Hub s povoleným původem panelu a statický server, např.
`cd hub && cargo run -- --cors-origin http://localhost:8766` a `cd dashboard && python3 -m http.server 8766`, pak `http://localhost:8766`.
Test: `cd hub && cargo build && cd ../dashboard && NODE_PATH=$(npm root -g) node tests/e2e.js`.

Obsah: přehled (čekající žádosti, denní rozpočet YouTube API, režim a Shorts), žádosti, pravidla (názvy videí z Hubu), zařízení (přidání, poslední aktivita, **okamžité zrušení tokenu**), historie.

Nové koncové body Hubu: `GET /v1/devices`, `DELETE /v1/devices/:id`, `GET /v1/status` (jen rodič; tokeny a klíč se nikdy nevrací).

Omezení: panel nemá vlastní PIN ani druhý faktor, kdo má rodičovský token, může vše. Pro přístup z internetu je nutné HTTPS/VPN. Zobrazení pravidel s názvy videí stojí rozpočet API jen při cache miss (prvních 50 videí). Vzhled jsem v prohlížeči neposuzoval vizuálně, jen funkčně (E2E).
