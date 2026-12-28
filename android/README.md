# NMS Android app

A client for the NMS server in plain Kotlin: no Android Studio, no Compose, no XML layouts. Android 8.0 or newer.

## Build

```powershell
cd android
.\build-android.ps1          # nms-mobile-debug.apk, for testing
.\build-android.ps1 -Test    # runs the tests first (large download the first time)
```

Install the APK with `adb install -r`, or copy it to the phone and open it.

### Release build

The key is `nms.jks`, its password is in `keystore.properties` (both in this folder, ignored by Git). **Keep a copy of both files in a safe place**: without them, installed apps cannot be updated. Only if you have no key yet:

```powershell
keytool -genkeypair -v -keystore nms.jks -alias nms -keyalg RSA -keysize 2048 -validity 10000
```

Create `android/keystore.properties`:

```properties
KEYSTORE_FILE=nms.jks
KEYSTORE_PASSWORD=...
KEY_ALIAS=nms
KEY_PASSWORD=...
```

For each new version, raise `versionCode` and `versionName` in `app/build.gradle.kts`, then run `.\build-android.ps1 -Release`. This also copies the app to `client/public/app`. Commit that folder: the next server release then offers the app under System > Android App and on the sign-in page.

A phone with the debug app must uninstall it before the first release app: they are signed with different keys.

## What each role sees

The rules are in `Roles.kt` and follow `client/js/utils/roles.js` and `oltModules()` in `client/js/core/shell.js`. Change them together. They only decide what is shown: the server checks the role and areas on every request.

| | Viewer | Billing | Technician | Lead technician | Admin / super admin |
|---|---|---|---|---|---|
| OLTs, ONUs, alerts, FTTH map | yes | yes | yes | yes | yes |
| Service plan and price of an ONU | no | yes | yes | yes | yes |
| Create plans, assign them to ONUs | no | yes | no | no | yes |
| Home page with problems first | no | no | yes | yes | no |
| Jobs (beta) | no | no | own jobs | assigns technicians | assigns both |
| Routers | yes | no | no | no | yes |
| Topology page | no | no | no | yes | yes |
| Connect / disconnect | no | no | no | no | yes |
| PON monitoring; ZTE discovery, registration, profiles, history | no | no | no | no | yes |
| Users, areas, backup, activity log | no | no | no | no | yes |

## How it works

Every page is native; the app contains no web pages.

| File | Purpose |
|---|---|
| `MainActivity.kt` | Sign-in, tabs, page stack, session |
| `Screen.kt`, `Forms.kt`, `Ui.kt`, `Charts.kt` | Building blocks: pages, forms, look, dropdowns, charts |
| `Screens.kt`, `AdminScreens.kt`, `RouterScreens.kt` | Home, alerts, settings; users, areas, backup; routers and PPPoE |
| `OltScreens.kt`, `OnuScreens.kt`, `ZteScreens.kt` | OLTs, ONUs, and changes to a ZTE OLT |
| `WorkScreens.kt` | Problems, service plans, jobs |
| `MapScreens.kt`, `MapView.kt` | FTTH map, topology, CSV |
| `AlertService.kt` | Alerts in the background |
| `Live.kt`, `Api.kt`, `Models.kt` | WebSocket, REST calls, data |
| `Settings.kt`, `res/raw/id.txt` | Theme, language, Indonesian texts |

- **Server version:** the app needs the server of the same release (`app_sessions` table, `/ws?mode=alerts`).
- **Session:** the app stores a token, never the password. A phone stays signed in until it was not used for 30 days. Signing out, a changed password (on the other phones) or deleting the user ends it at once.
- **Connection:** use `https://`. The app accepts `http://` for a local network, after a warning.
- **Map:** the maps come from the map servers set on the NMS server (OpenStreetMap, and the satellite map from `SATELLITE_TILE_URL`) and are kept on the phone.

## Background alerts

The app keeps one connection to your own server, without Google services. Android requires a small permanent notification for this. It starts after sign-in and after a restart of the phone, and can be turned off under More > Settings.

For alerts that arrive on time:

1. Allow notifications.
2. Allow the app to run in the background (Settings shows this until it is done).
3. On Xiaomi, Oppo, Vivo, Realme and some others, also allow "Autostart" in the Android settings.

## Texts and icons

Write texts as `tr("English text")` and add a line `English text = Indonesian text` to `res/raw/id.txt`. A test fails when one is missing. Messages from the server itself are in English.

The icons are from [Lucide](https://lucide.dev) (ISC licence).
