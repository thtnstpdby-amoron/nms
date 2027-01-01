# Configuration

Application configuration lives in two places:

1. **`.env.production`** (or `.env.development`) — infrastructure settings:
   database connection, secrets, ports. Loaded by `index.js` via `dotenv`
   based on `NODE_ENV`.
2. **The database and `src/data/oltlist.json`** — your actual OLTs, routers,
   users, and areas. These are managed through the web UI after first login,
   not through environment variables or config files you hand-edit.

The standard installer (`installer/install.sh`) generates `.env.production`
for you with secrets already filled in. This file documents what each
variable means, in case you're configuring by hand, running in development,
or need to change something after install.

## Environment variables

| Variable | Required | What it's for |
|---|---|---|
| `NODE_ENV` | Yes | `production` or `development`. Selects which `.env.*` file `index.js` loads. |
| `DB_HOST` | Yes | PostgreSQL host. `localhost` for a standard single-server install. |
| `DB_PORT` | Yes | PostgreSQL port. Usually `5432`. |
| `DB_NAME` | Yes | Database name. The installer creates `nms`. |
| `DB_USER` | Yes | Database role. The installer creates `nms`. |
| `DB_PASSWORD` | Yes | Password for `DB_USER`. The installer generates a random 24-byte hex value. |
| `CREDENTIAL_ENCRYPTION_KEY` | Yes | AES-256-GCM key used to encrypt OLT/router SSH and SNMP credentials at rest (`src/utils/crypto.js`). **The app refuses to start without this set** — there is no plaintext fallback. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Losing this key makes every stored device credential unrecoverable; back it up outside the database. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | For push notifications | Web Push (VAPID) keypair. Generate with `npx web-push generate-vapid-keys`. `VAPID_SUBJECT` must be a `mailto:` address. Push notifications are a no-op without these, not a startup failure. |
| `FCM_SERVICE_ACCOUNT_JSON` | Not used yet | Leave empty. The Android app gets its alerts directly from this server. |
| `ONU_API_PORT` / `API_PORT` | For the `api/` service | Port the separate read-only ONU API listens on. The main installer prompt calls this "Port for the API" and writes it as `API_PORT`; `ONU_API_PORT` is the equivalent variable read directly by `api/server.js` — keep them in sync if you set both by hand. |
| `INTERNAL_API_KEY` | For the `api/` service | Shared secret the read-only API expects from its callers. The installer generates this; retrieve it later with `nms api-key show`, rotate with `nms api-key rotate`. |
| `ONU_LIST_JSON_PATH` | For the `api/` service | Absolute path to `oltlist.json`, so the read-only API can resolve OLT identities without going through the main app's database. |
| `TRUST_PROXY` | No | Which reverse proxy may set `X-Forwarded-For` / `X-Forwarded-Proto` (Express `trust proxy` syntax). Default `loopback`: nginx on this server, as the installer sets it up. If the proxy runs on another host, set its IP address or subnet; otherwise every user shares the proxy's address in the login limiter. |
| `SATELLITE_TILE_URL` | No | Satellite tiles for the FTTH Map, as a `{z}/{x}/{y}` URL. Default: Esri World Imagery. Check that the provider's terms allow your use (Esri asks a licence or an ArcGIS key for commercial use). A key in this URL is visible to signed-in users, so restrict it to your domain at the provider. `off` hides the satellite view. |
| `SATELLITE_ATTRIBUTION` | No | Copyright text shown on the map for a custom `SATELLITE_TILE_URL`. |
| `ONU_WEB_URL` | For "Open web page" of an ONU | Public address of the ONU web gateway, `https://<domain>:8443` in the installer's Caddy setup. Empty: the feature is off. The server needs a route to the customer addresses. |
| `ONU_WEB_PORT` | No | Local port of that gateway. Default `8082`; it listens on 127.0.0.1 only. |
| `ONU_WEB_ACCESS_RANGES` | No | Which addresses may open the web page of an ONU registered with the older "flow" template and the standard security settings. One or more ranges, separated by commas: `203.0.113.0/24`, `203.0.113.10-203.0.113.20` or a single address, up to 20. Default: `172.16.0.0-172.16.254.254,192.168.0.0-192.168.254.254`. The installer adds the addresses of this server, which "Open web page" needs. Restart after a change. Used for new registrations; an existing ONU keeps its list until the security setting is turned off and on again. |
| `BILLING_CURRENCY` | No | Currency of the service plan prices, as a three-letter code. Default `IDR`. Changing it does not convert prices. |
| `BACKUP_DIR` | No | Where database/config backups are written and read from. Defaults to `<install dir>/backups`. |
| `BACKUP_SCHEDULE_MS` | No | Interval in milliseconds for automatic scheduled backups (in addition to on-demand "Create Backup Now" from the UI). `0` or unset disables the schedule. |

## Adding OLTs and routers

Devices are **not** configured via environment variables. After logging in:

1. Go to the OLT (or router) management page and add a device: name, IP,
   SSH port/username/password, and (for SNMP-based polling) SNMP version and
   community string / credentials.
2. These are encrypted with `CREDENTIAL_ENCRYPTION_KEY` before being written
   to `src/data/oltlist.json` (or `devicelist.json` for routers) — see
   `src/olt/oltStore.js`.
3. Nothing about a specific OLT's IP, credentials, or vendor needs to go in
   `.env.*` or any file you hand-edit.

## Users, roles, and POP areas

The first SA(HAL) account is created once, at `/setup`, right after install
(this endpoint disables itself after the first account exists). Additional
users, their roles (`SA(HAL)`, `admin`, `lead-technician`, `technician`, `viewer`; see the
table in `API_DOCUMENTATION.md`), and
POP area assignments are managed from the **Manage Users** / **POP areas**
screens by any SA(HAL) user — this is a pre-existing multi-user,
area-scoped access control system, preserved as-is per the instruction not to
remove working features even though a single-administrator setup doesn't
require it.

## Changing configuration after install

- Edit `/opt/nms/.env.production` directly for anything in the table above,
  then `sudo systemctl restart nms` (and `nms-api` if you changed an
  API-related value).
- Use `nms env` to see current (non-secret) values without opening the file.
- Use `nms api-key rotate` rather than hand-editing `INTERNAL_API_KEY`, since
  it also restarts `nms-api` for you.
