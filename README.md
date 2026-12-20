# FamilyShield

Hybridní ochrana rodiny: blokování reklam a trackerů (DNS), rodičovská kontrola a bezpečný přehrávač schválených videí z YouTube. Cíle: Android a Samsung TV (další platformy v architektuře).

**Stav: raný prototyp, ne hotový produkt.** Přesný přehled omezení a plán: [`docs/01-TECHNICKA-ANALYZA.md`](docs/01-TECHNICKA-ANALYZA.md).

| Složka | Obsah | Stav |
|---|---|---|
| `core/` | `fs-core` (Rust): DNS parser, matcher, blocklisty, politika, pravidla pro videa, ověření podpisů | 26 testů prochází |
| `core-wasm/` | most na jádro pro web/TV (WASM) | 2 testy |
| `hub/` | Hub v0 (Rust, SQLite, REST): politika, pravidla, schvalování, historie, role rodič/zařízení | 12 testů (API, YouTube přes Hub s mock upstreamem, TLS s vlastním certifikátem) |
| `player/` | webový přehrávač (PWA) + E2E test s mock daty | napojení na Hub + E2E proti skutečnému Hubu; skutečné přehrávání z YouTube neověřeno |
| `docs/` | technická analýza, omezení platforem | k schválení |

Neexistuje: dashboard nad Hubem, podpisy zařízení v Hubu, omezení počtu požadavků, klasifikátor obsahu, Android agent, Samsung Tizen aplikace.

Test jádra: `cd core && cargo test`. Spuštění přehrávače: viz [`player/README.md`](player/README.md).

Licence zatím nevybrána (v `Cargo.toml` je předběžně GPL-3.0-or-later).
