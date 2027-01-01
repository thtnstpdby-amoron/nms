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

| | Technician | Lead technician | Administrator | SA(HAL) | Viewer |
|---|---|---|---|---|---|
| Tabs (between Home and More) | Jobs, Clients, Map | OLT, Jobs, Map | Clients, Plans, Map | OLT, Routers, Map | OLT, Routers, Map |
| Clients | look | edit | edit | edit | no |
| Plans, next payment, payments | look | look | edit | edit | no |
| Jobs (beta) | own jobs | own jobs, asks for jobs | no | gives jobs to a team | no |
| Alerts (bell at the top), problems | no | yes | no | yes | no |
| Own position always on the map | yes | yes | no | no | no |
| Places on the map, topology page | look at the map | edit | edit clients | edit | look at the map |
| OLTs and ONUs | no | look | no | everything | look |
| Routers | no | no | no | everything | look |
| Users, POP areas, backup, activity log | no | no | no | yes | no |

## How it works

Every page is native; the app contains no web pages.

| File | Purpose |
|---|---|
| `MainActivity.kt` | Sign-in, tabs, page stack, session |
| `Screen.kt`, `Forms.kt`, `Ui.kt`, `Charts.kt` | Building blocks: pages, forms, look, dropdowns, charts |
| `Screens.kt`, `AdminScreens.kt`, `RouterScreens.kt` | Home, alerts, settings; users, areas, backup; routers and PPPoE |
| `OltScreens.kt`, `OnuScreens.kt`, `ZteScreens.kt` | OLTs, ONUs, and changes to a ZTE OLT |
| `Clients.kt` | Clients, plans, payments |
| `WorkScreens.kt`, `PhotoProvider.kt` | Problems, jobs, photos of a job |
| `InstallScreens.kt` | New installations (place, register the ONU), work history of a client, registration profiles |
| `MapScreens.kt`, `MapView.kt`, `Sheet.kt` | FTTH map, its drawer, the place picker |
| `PlaceScreens.kt` | OTB, ODPD, ODC, ODP, closures, poles, topology of all OLTs, CSV. KMZ files are imported on the web page only |
| `CableScreens.kt` | Cables and cores, port and core of an ODP, choosing the way of a cable or drop core, pictures of the house. Moving a cable from pole to pole is done on the web only |
| `OdpScreens.kt` | Which client is on which ODP: choose the ODP on the map, tick clients for an ODP, areas |
| `AlertService.kt` | Alerts in the background |
| `Live.kt`, `Api.kt`, `Models.kt` | WebSocket, REST calls, data |
| `Settings.kt`, `res/raw/id.txt` | Theme, language, Indonesian texts |

- **Server version:** the app needs the server of the same release (`app_sessions` table, `/ws?mode=alerts`).
- **Session:** the app stores a token, never the password. A phone stays signed in until it was not used for 30 days. Signing out, a changed password (on the other phones) or deleting the user ends it at once.
- **Connection:** use `https://`. The app accepts `http://` for a local network, after a warning.
- **Map:** the maps come from the map servers set on the NMS server (OpenStreetMap, and the satellite map from `SATELLITE_TILE_URL`) and are kept on the phone.

## Background alerts

For SA(HAL), lead technicians and technicians (job messages). The app keeps one connection to your own server, without Google services. Android requires a small permanent notification for this. It starts after sign-in and after a restart of the phone, and can be turned off under More > Settings.

For alerts that arrive on time:

1. Allow notifications.
2. Allow the app to run in the background (Settings shows this until it is done).
3. On Xiaomi, Oppo, Vivo, Realme and some others, also allow "Autostart" in the Android settings.
4. Press **Send a test alert** in Settings. It must make a sound. Settings also warns when an alert channel is silent or the notification volume is off.

The alerts page filters by state, area, device, period, kind and words; the server does it (`GET /api/alerts`), over all alerts it keeps.

Pressing an alert, in Android or in the app, opens what it is about: the client, else the ONU, the OLT or the router. A PPPoE alert opens the client when the account is linked to an ONU, else the account on its router (SA(HAL) only). A job message opens the job.

- **Channels:** Android keeps the first importance of a channel for good. To make a channel louder it needs a new name (`loud-…` in `AlertService.kt`).
- **Many at once:** ONU, client and PPPoE alerts within 3 seconds of another alert come without a sound of their own. OLT, router and job messages always ring.
- **Job messages:** the server keeps them for 30 days (`job_notices`). After a time without network the app asks for what it missed.

## Texts and icons

Write texts as `tr("English text")` and add a line `English text = Indonesian text` to `res/raw/id.txt`. A test fails when one is missing. Messages from the server itself are in English.

The icons are from [Lucide](https://lucide.dev) (ISC licence).
