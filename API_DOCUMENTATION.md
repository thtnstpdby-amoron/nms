# API Documentation

This application exposes two interfaces: a small REST API for
authentication, setup, and a few bulk/administrative operations, and a
WebSocket protocol that carries the bulk of device operations (OLT/router
connect, ONU management, live status push). There is also a **separate,
read-only HTTP API** (`api/`) meant for external consumers, documented at the
end.

All REST and WebSocket endpoints below require an authenticated session
(a cookie set by `/api/login`) unless noted otherwise.

## REST API (`src/server/routes/`)

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/login` | Authenticate, sets the session cookie. With `client: "android"` and `device` in the body: a 30-day phone session that survives a server restart. |
| POST | `/api/logout` | End the session. |
| GET | `/api/session` | Current session info (whoami). |
| GET | `/api/users` | List users (SA(HAL)). |
| POST | `/api/users` | Create a user (SA(HAL)). |
| DELETE | `/api/users/:id` | Remove a user (SA(HAL)). |
| PATCH | `/api/users/:id` | Change role, areas or password of a user (SA(HAL)). The last SA(HAL) cannot be removed. |
| POST | `/api/change-password` | Change the caller's own password. |
| GET | `/api/push/public-key` | VAPID public key, for the browser push subscription flow. |
| POST | `/api/push/subscribe` / `/api/push/unsubscribe` | Manage this browser's push subscription. |
| GET | `/api/activity-log` | Query the audit log (category/actor/date/search filters). |
| GET | `/api/device-notifications` | In-app notification feed. Alerts name what they are about: `customer_id`, `onu_olt_id` + `onu_index`, `pppoe_user`. |
| GET | `/api/alerts` | The alerts of the caller's areas (SA(HAL), lead technicians), filtered together: `state` (`open`, `closed`, `unread`, `all`), `category`, `area`, `device` (`olt:<id>`, `router:<id>`), `days`, `q`, `before`, `limit`. Answers `alerts`, `more`, `counts` per category and `areas`. |
| GET | `/api/areas`, `/api/areas/manage` | POP areas: those of the caller (`areas` names, `list` with ids); all of them with their use (SA(HAL)). |
| POST | `/api/areas/manage` | Create a POP area. |
| PATCH/DELETE | `/api/areas/manage/:id` | Rename or delete a POP area. |
| GET/PUT | `/api/areas/map` | SA(HAL). The areas of the map with their POP area, and links between two POP areas that exist already; `PUT {areas: [{id, popAreaId}]}` assigns them. |
| GET/PUT | `/api/topology/olts/:oltId/routers` | Router-to-OLT topology links. |
| GET/POST | `/api/topology/olts/:oltId/areas` | Areas of an OLT (`?free=1`: also those without an OLT). |
| POST | `/api/topology/areas` | Add an area without an OLT; `popAreaId` is its POP area. |
| PATCH/DELETE | `/api/topology/areas/:id` | Change or delete an area; `oltId` (or `null`) fixes or frees its OLT, `popAreaId` changes its POP area. |
| GET/POST/DELETE | `/api/topology/areas/:areaId/odps`, `/api/topology/odps/:id` | ODP (distribution point) management. |
| GET | `/api/topology/olts/:oltId/onus`, `/api/topology/odps/:odpId/onus` | ONUs by OLT or by ODP. |
| POST | `/api/topology/olts/:oltId/onus/bulk-assign` | Bulk-assign ONUs to an ODP. |
| POST | `/api/topology/olts/:oltId/onus/:onuIndex/web` | Returns `{url}`: a one-time link (1 minute) to the web page of the ONU, through this server. SA(HAL) and lead technicians only. |
| PUT | `/api/topology/olts/:oltId/onus/:onuIndex/pppoe` | Edit one ONU's PPPoE config via REST (bulk-friendly alternative to the WS path). |
| GET | `/setup/status`, `/setup/db-check` | Pre-install health checks, used by `/setup`. |
| POST | `/setup/create-admin` | Create the first admin account. **Disables itself once any admin exists.** |
| GET | `/setup/generate-secret` | Generates a random secret (used by the setup UI to suggest `CREDENTIAL_ENCRYPTION_KEY`). |
| GET | `/api/backup` | List backups (SA(HAL)). |
| POST | `/api/backup` | Create a backup now (SA(HAL)). |
| GET | `/api/backup/:filename/download` | Download a backup archive (SA(HAL)). |
| POST | `/api/backup/:filename/restore` | Restore from a backup, after an automatic safety backup (SA(HAL)). |
| DELETE | `/api/backup/:filename` | Delete a backup (SA(HAL)). |
| POST | `/api/backup/upload` | Upload a backup archive to restore from (SA(HAL)). Raw `application/octet-stream` body, 512 MB limit. |
| GET | `/api/server` | Version of the server, whether it can be updated from here, and the current or last update (SA(HAL)). |
| GET | `/api/server/releases` | Newer releases (`?fresh=1` asks GitHub again) (SA(HAL)). |
| POST | `/api/server/update` | `{tag}`: asks the root service of the machine to install this release (SA(HAL)). Answers 202; follow it with `GET /api/server`. |
| GET/POST | `/api/billing/plans` | Service plans with price and number of clients; add one (admin, SA(HAL)). |
| PATCH/DELETE | `/api/billing/plans/:id` | Change or delete a plan (admin, SA(HAL)). A plan in use cannot be deleted. `registrationProfileId` is seen and changed by SA(HAL) only. |
| GET/POST | `/api/billing/registration-profiles` | SA(HAL). How a ZTE OLT registers an ONU: `{name, onuType, tcontProfile, downProfile, vlan, vlanProfile, lanPort}`. A plan points at one. |
| PATCH/DELETE | `/api/billing/registration-profiles/:id` | SA(HAL). Change or delete one. One that a plan uses cannot be deleted. |
| GET | `/api/customers/:id/work` | Everyone who sees the client. The finished jobs there: kind, report, team, registered ONU, photos. |
| GET | `/api/customers/:id/work/:jobId/files/:fileId` | One of these photos. |
| GET | `/api/customers` | All clients of the caller's areas with plan, next payment (`dueOn`) and the state of their device. Technicians get no OLT, PON or router data. |
| GET | `/api/customers/options` | Networks, ODPs with free ports and their place and devices without a client, for the client form. |
| GET | `/api/customers/:id`, `/api/customers/:id/history` | One client with device metrics; the signal over time (`?range=1h\|6h\|24h\|7d\|30d`). |
| POST | `/api/customers/from-devices` | Make a client for every ONU that has none. |
| POST | `/api/customers/bulk` | `{ids, action, value}`, action `plan`, `due`, `paid` or `status` (admin, SA(HAL)). |
| POST | `/api/customers/odp` | `{ids, odpId, odpPort?}`: puts clients on an ODP, or takes them off (`odpId: null`). All or none. Their devices follow. A port can be given for one client only (admin, lead-technician, SA(HAL)). |
| GET | `/api/customers/:id/odps` | The ODPs this client can be put on. This and the five rows below: who edits clients, and a technician with an open job at the client. |
| PUT | `/api/customers/:id/odp` | `{odpId, odpPort}`. |
| GET | `/api/customers/:id/drop` | Up to three suggested ways for the drop core (not admin). |
| PUT/DELETE | `/api/customers/:id/drop` | `{path}`: saves the way of the drop core (not admin). |
| POST | `/api/customers/:id/photos` | A picture of the house: the picture itself as the body (4 MB, at most 3 per client). |
| GET/DELETE | `/api/customers/:id/photos/:photoId` | Everyone who sees the client may look. A technician deletes only own pictures. |
| POST | `/api/ftth/olts/:oltId/customers` | Add a client. |
| GET/PATCH/DELETE | `/api/ftth/customers/:id` | The stored data of a client, for the form. Technicians cannot change it. |
| GET | `/api/ftth/map`, `/api/ftth/live` | The fibre network of the caller's POP areas, and the state of its devices. |
| POST/PATCH/DELETE | `/api/ftth/otbs`, `/odcs`, `/otbs/:id`, `/odcs/:id` | OTB (also `otbType: "odpd"`) and ODC. `oltId` is optional: without it the clients decide. |
| POST/PATCH/DELETE | `/api/ftth/points`, `/api/ftth/points/:id` | Closures, poles, servers (POP), cable slack, others (SA(HAL), lead technicians). |
| POST | `/api/ftth/routes` | `{from: "odc:5", to: "odp:7"}`: up to three ways for a cable, with the poles and cables around. This and the rows below: SA(HAL), lead technicians; who sees the map may read. |
| POST | `/api/ftth/cables` | `{from, to, path, coreCount, coreNumber?, name?}`. A point of `path` is `[lat, lng]` or `[lat, lng, poleId]`. |
| GET/PATCH/DELETE | `/api/ftth/cables/:id` | A cable with its cores: colour, where each comes from and goes to. |
| PUT | `/api/ftth/cables/:id/path` | `{path}`: a corrected way. An import never changes it afterwards. |
| PATCH | `/api/ftth/cores/:id` | `{number, color, tube, notes, from, port, fromCoreId, to}`; `fromCoreId` joins it to a core of another cable. |
| GET | `/api/ftth/feed-options?source=odc:5&odp=7` | Free ports of the source and the cables within 30 m of the ODP. |
| GET/PUT | `/api/ftth/odps/:id/feed` | Where an ODP gets its signal from: `{source, port, coreId}`; the source is an ODC or another ODP. |
| POST | `/api/ftth/import-map/preview` | The `.kmz` or `.kml` file itself as the body (20 MB). Saves nothing; answers a `token` and what would be added. |
| POST | `/api/ftth/import-map/plan`, `/commit`, `/discard` | `{token, options}`: the same preview with other choices; save everything or nothing; forget the file. |
| GET | `/api/problems` | Unreachable OLTs and ONUs with LOS, weak signal, offline or no power, with their client (SA(HAL), lead technicians). |
| GET/POST | `/api/jobs` | Beta. Jobs the caller may see (`?mine=1`: own jobs, `?customer=ID`: of one client); create one for a team (SA(HAL)). |
| POST | `/api/jobs/requests` | Beta. A lead technician asks for a job. |
| GET | `/api/jobs/assignees` | Beta. Technicians and lead technicians with their open jobs (SA(HAL)). |
| GET | `/api/jobs/notices?after=ID` | Beta. What the caller was told about jobs since that notice (`{last, notices}`), for a phone that was offline. |
| GET/PATCH | `/api/jobs/:id` | Beta. One job (`type`: `installation`, `repair` or `other`) with client, photos and report; change it or approve a request (SA(HAL)). |
| POST | `/api/jobs/:id/status` | Beta. `{status, report}`: `in_progress`, `done` (needs a report), `cancelled`, `rejected` or `assigned` (open again). |
| POST | `/api/jobs/:id/delay`, `/api/jobs/:id/delay/answer` | Beta. The team asks for another day `{to, reason}`; SA(HAL) answers `{accept}`. |
| POST | `/api/jobs/:id/location` | Beta. `{latitude, longitude}`: corrects the client's place. Only the team of an open job of the type `installation`. |
| POST | `/api/jobs/:id/onu/search` | Beta. Same people. The ONUs that wait for registration on the ZTE OLT of the client: `{serial, vendor, likely}`. |
| POST | `/api/jobs/:id/onu` | Beta. Same people. `{serial}`: registers this ONU with the plan's registration profile and links it to the client. Can take a minute. |
| POST | `/api/jobs/:id/files` | Beta. Add a photo: the picture itself as the body. |
| GET/DELETE | `/api/jobs/:id/files/:fileId` | Beta. Read or delete a photo. |
| GET | `/app/nms.apk`, `/app/version.json` | The Android app and its version. No sign-in needed. |

Which role may do what is in `src/utils/roles.js`:

| | SA(HAL) | admin | lead-technician | technician | viewer |
|---|---|---|---|---|---|
| Users, POP areas, backup, activity log, device settings | yes | no | no | no | no |
| OLTs and ONUs | yes | no | look | no | look |
| Routers | yes | no | no | no | look |
| Alerts and problems | yes | no | yes | no | no |
| Clients | edit | edit | edit | look | no |
| Plans, next payment, payments | edit | edit | look | look | no |
| Map, cables | edit | clients | edit | look; ODP port and drop core of the client of an own open job | look |
| Jobs (beta) | gives them | no | own jobs, asks for jobs | own jobs | no |

All roles except SA(HAL) see only the POP areas given to them.

## WebSocket protocol

Connect to the same origin's WebSocket endpoint after logging in (the
session cookie authenticates the upgrade). Every message is a JSON object;
the request carries an `action` field naming the command, and most replies
mirror it back:

```jsonc
// client -> server
{ "action": "olt-reboot-onu", "oltId": "<olt-id>", "onuIndex": "285278465.3", "dryRun": true }

// server -> client (OLT/SSH commands use this envelope: type "olt-ssh")
{ "type": "olt-ssh", "op": "reboot-onu", "oltId": "<olt-id>", "reqId": null,
  "ok": true, "data": { /* operation-specific payload */ } }
```

### Two-layer result convention

Most OLT/SSH and VLAN commands reply with an **outer** transport-level
`ok`/`error` (did the command run at all — OLT found, no exception) and,
when `ok: true`, an **inner** `data.ok`/`data.validation` for recoverable
business-logic failures (e.g. "VLAN id out of range"). Client code should
check `data.ok === false` for validation messages, not just the outer `ok`.
This mirrors the existing pattern in `oltSshManager.js`'s plan-result
handling and is used consistently by the VLAN and OLT-SSH command modules
added or extended this round.

### Command categories (63 total actions; see `src/server/commands/*.js` for
the authoritative, per-command implementation — this is a map, not a full
spec of every field):

| File | Covers |
|---|---|
| `routerCommands.js` | MikroTik router CRUD, connect/disconnect, credentials |
| `oltCommands.js` | OLT CRUD, connect/disconnect, live detail push (`get-olt-detail`), credentials |
| `oltSshCommands.js` | SSH-backed OLT/ONU operations: cards, uncfg, PON ONUs, ONU config/PPPoE, registration, edit, remove, reboot, LAN ports, profiles, config jobs, unsaved-changes recovery, flash write |
| `pingCommands.js` | Start/stop live ping to a router or device |
| `ipCommands.js` | IP address management on routers |
| `pppoeCommands.js` | PPPoE secrets/sessions on routers (add/edit/remove/enable/disable/kick, active sessions, profiles) |
| `interfaceCommands.js` | Router interface edits |
| `historyCommands.js` | Interface traffic history |
| `notificationCommands.js` | In-app notification read/mark-read |
| `vlanCommands.js` | VLAN database CRUD and membership (new this round) |

### Live state push

Besides replying to specific actions, the server broadcasts state changes to
all connected clients of a session when the router or OLT list changes
(`broadcastState()` / `broadcastOltState()`), and pushes live OLT detail
(`get-olt-detail` → `{type: 'olt-detail', data: {onus, ...}}`) with
SNMP-derived `status`/`rxPowerDbm`/`txPowerDbm`/etc. per ONU — this is the
data source the dashboard, topology, and PON-port grid pages read from,
deliberately in preference to the raw CLI `admin`/`omcc`/`phase` fields
(see `ARCHITECTURE.md`). Each ONU also has `servicePlan` (not for viewers).
A user whose job is new or changed gets `{type: 'notification-job', data}`.

### Authorization

- `ADMIN_ONLY_ACTIONS` (in `wsController.js`) gates the more sensitive
  actions (anything that reads credentials, changes OLT/ONU config, or
  touches VLANs) to the `SA(HAL)` role.
- A second `authorizeCommand()` check enforces area-based device access for
  all other roles. `admin` and `technician` get no OLT or router data at all.
- Admin actions are audit-logged automatically (`shouldAudit()`), with
  passwords/secrets/community strings redacted before the detail is written.

## Read-only ONU API (`api/`)

A separate Express service (default port `4001`, see `ONU_API_PORT` /
`API_PORT` in `CONFIGURATION.md`), intended for external systems (billing,
monitoring) that need read access to ONU/OLT data without full NMS
credentials.

- Authenticated via a single shared secret header, checked against
  `INTERNAL_API_KEY` (`api/middleware/auth.js`).
- Routes: `api/routes/olts.js` (OLT list/detail) and `api/routes/onus.js`
  (ONU list/detail, likely filterable by OLT — check that file directly for
  exact query parameters, since this document intentionally doesn't restate
  every field to avoid drifting out of sync with the code).
- Reads the same `oltlist.json` as the main app (`ONU_LIST_JSON_PATH`) and
  the same Postgres database, but runs as its own process/systemd unit
  (`nms-api`) so an external integration can't affect the main app's
  availability.
