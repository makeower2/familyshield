# FamilyShield

Hybridní ochrana rodiny: blokování reklam a trackerů (DNS), rodičovská kontrola a bezpečný přehrávač schválených videí z YouTube. Cíle: Android a Samsung TV (další platformy v architektuře).

**Stav: raný prototyp, ne hotový produkt.** Přesný přehled omezení a plán: [`docs/01-TECHNICKA-ANALYZA.md`](docs/01-TECHNICKA-ANALYZA.md).

| Složka | Obsah | Stav |
|---|---|---|
| `core/` | `fs-core` (Rust): DNS parser, matcher, blocklisty, politika, pravidla pro videa, ověření podpisů | 33 testů prochází (vč. pravidel „podobná videa“ a paketové logiky pro VPN) |
| `core-wasm/` | most na jádro pro web/TV (WASM) | 3 testy |
| `hub/` | Hub v0 (Rust, SQLite, REST): politika, pravidla, schvalování, historie, role rodič/zařízení | 20 testů (API, zařízení, limity, podobná videa, YouTube přes Hub s mock upstreamem, TLS s vlastním certifikátem) |
| `player/` | webový přehrávač (PWA) + E2E test s mock daty | napojení na Hub + E2E proti skutečnému Hubu; skutečné přehrávání z YouTube neověřeno |
| `dashboard/` | panel rodiče nad Hubem (přehled a kvóta, žádosti, pravidla s názvy videí, zařízení se zrušením přístupu, historie) | E2E proti skutečnému Hubu (mock YouTube API) |
| `core-android/`, `android/` | Android agent: DNS-only VPN (`VpnService`) nad `fs-core` přes JNI | APK se sestaví, JNI a logika testovány na hostiteli; **nikdy neběželo na zařízení** |
| `docs/` | technická analýza, omezení platforem | k schválení |

Neexistuje: podpisy zařízení v Hubu, klasifikátor obsahu, Samsung Tizen aplikace. Android agent je jen prototyp bez napojení na Hub, viz [`android/README.md`](android/README.md).

Test jádra: `cd core && cargo test`. Panel rodiče: `dashboard/README.md`. Spuštění přehrávače: viz [`player/README.md`](player/README.md).

Licence zatím nevybrána (v `Cargo.toml` je předběžně GPL-3.0-or-later).
