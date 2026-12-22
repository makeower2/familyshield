# FamilyShield – Android agent (prototyp)

DNS-only VPN (`VpnService`): do TUN se směruje **jen** virtuální DNS adresa `10.111.0.1`, veškerý ostatní provoz jde mimo VPN. Rozhodování dělá `fs-core` (Rust, modul `core/src/tun.rs`) přes JNI (`core-android/`); Kotlin jen přenáší bajty. Zablokovaný dotaz dostane odpověď `0.0.0.0` / `::`, ostatní se přepošlou na DNS server skutečné sítě (nebo `1.1.1.1`, když ho síť neuvádí).

## Sestavení
```
rustup target add aarch64-linux-android x86_64-linux-android armv7-linux-androideabi
export ANDROID_HOME=… ANDROID_NDK_HOME=…/ndk/26.3.11579264
./build-native.sh                 # .so do app/src/main/jniLibs/
(cd ../core-android && cargo build)   # hostitelská knihovna pro JVM test
./gradlew :app:testDebugUnitTest :app:assembleDebug
```
Potřebuje Android SDK 34 (`local.properties` s `sdk.dir`).

## Co je ověřeno
- Logika paketů v Rustu (`cd core && cargo test`): IPv4/UDP obálka s kontrolními součty, blokace/přeposlání, zahazování poškozených paketů.
- JNI rozhraní: JVM test volá skutečnou Rust knihovnu stejnými podpisy jako aplikace.
- APK se sestaví (arm64-v8a, armeabi-v7a, x86_64).

## Co NENÍ ověřeno
- **Aplikace nikdy neběžela na zařízení ani v emulátoru** (sandbox nemá KVM). `VpnService`, směrování, přeposílání DNS, přepínání sítí Wi‑Fi/mobil, notifikace a životní cyklus služby jsou neověřené.
- Spotřeba baterie a paměti, chování po restartu zařízení.

## Známá omezení / chybí
- DNS přes TCP, DoT/DoH a „Soukromé DNS“ v Androidu obcházejí filtr (aplikace s vlastním DoH, např. prohlížeče); IPv6 DNS server není podporován.
- Seznam blokací je jen **ukázkový** (`assets/blocklist.txt`), žádné aktualizace ani kategorie.
- Není napojení na Hub (politika, párování, hlášení), PIN ani časové limity.
- Dítě může VPN vypnout v systému: aplikace to jen zobrazí (`onRevoke`), nezabrání tomu. Skutečná ochrana vyžaduje Device Owner (viz `docs/`).
- Minimální UI bez Compose, bez ikon a lokalizace.

## Přehrávač v aplikaci
Tlačítko „Otevřít přehrávač“ spustí `player/` (zabalený do APK) ve WebView na `https://appassets.androidplatform.net/player/` – bezpečný původ, takže PIN (WebCrypto) funguje bez HTTPS hostingu. Přehrávač se na Hub připojuje stejně jako ve webu (`#/hub`); Hub musí běžet na počítači v síti: `fs-hub --addr 0.0.0.0:8787 --cors-origin https://appassets.androidplatform.net` a v přehrávači zadat `http://<IP počítače>:8787`. Aplikace proto povoluje http (`usesCleartextTraffic`) a smíšený obsah jen pro tento WebView.

Neověřeno na zařízení: přehrávání přes YouTube IFrame z tohoto původu (možné chyby 150/153), spárování s Hubem po síti, chování mimo domácí síť (bez Hubu platí jen uložená pravidla). Oficiální YouTube a Brave přehrávač **nezablokuje**.

## Blokační seznam

`app/src/main/assets/blocklist.txt` = StevenBlack/hosts (MIT, ~92 000 domén) + doplněk reklamních sítí v mobilních hrách (AppLovin, Vungle, Unity Ads, IronSource, Mintegral, InMobi, Chartboost, …; celé domény i s podddoménami). Test `bundled_blocklist_blocks_game_ads_but_not_the_app` (core-android) hlídá, že seznam blokuje herní reklamy a nikdy nezablokuje YouTube, ytimg, googleapis ani doménu přehrávače. Reklamy se rozhodují jen podle DNS: aplikace s vlastním DoH nebo zapnuté Soukromé DNS filtr obejdou, reklama doručená ze stejné domény jako hra se nedá oddělit.
