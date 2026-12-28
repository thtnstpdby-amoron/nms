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
| GET | `/api/users` | List users (admin). |
| POST | `/api/users` | Create a user (admin). |
| DELETE | `/api/users/:id` | Remove a user (admin). |
| POST | `/api/users/:id/promote-super-admin` | Promote to super-admin (super-admin only). |
| POST | `/api/change-password` | Change the caller's own password. |
| GET | `/api/push/public-key` | VAPID public key, for the browser push subscription flow. |
| POST | `/api/push/subscribe` / `/api/push/unsubscribe` | Manage this browser's push subscription. |
| GET | `/api/activity-log` | Query the audit log (category/actor/date/search filters). |
| GET | `/api/device-notifications` | In-app notification feed. |
| GET | `/api/areas`, `/api/areas/manage` | List / manage area definitions. |
| POST | `/api/areas/manage` | Create or update an area. |
| DELETE | `/api/areas/manage/:id` | Delete an area. |
| GET/PUT | `/api/topology/olts/:oltId/routers` | Router-to-OLT topology links. |
| GET/POST/DELETE | `/api/topology/olts/:oltId/areas`, `/api/topology/areas/:id` | OLT-to-area links. |
| GET/POST/DELETE | `/api/topology/areas/:areaId/odps`, `/api/topology/odps/:id` | ODP (distribution point) management. |
| GET | `/api/topology/olts/:oltId/onus`, `/api/topology/odps/:odpId/onus` | ONUs by OLT or by ODP. |
| POST | `/api/topology/olts/:oltId/onus/bulk-assign` | Bulk-assign ONUs to an ODP. |
| POST | `/api/topology/olts/:oltId/onus/:onuIndex/web` | Returns `{url}`: a one-time link (1 minute) to the web page of the ONU, through this server. Not for viewers. |
| PUT | `/api/topology/olts/:oltId/onus/:onuIndex/pppoe` | Edit one ONU's PPPoE config via REST (bulk-friendly alternative to the WS path). |
| GET | `/setup/status`, `/setup/db-check` | Pre-install health checks, used by `/setup`. |
| POST | `/setup/create-admin` | Create the first admin account. **Disables itself once any admin exists.** |
| GET | `/setup/generate-secret` | Generates a random secret (used by the setup UI to suggest `CREDENTIAL_ENCRYPTION_KEY`). |
| GET | `/api/backup` | List backups (admin). |
| POST | `/api/backup` | Create a backup now (admin). |
| GET | `/api/backup/:filename/download` | Download a backup archive (admin). |
| POST | `/api/backup/:filename/restore` | Restore from a backup, after an automatic safety backup (admin). |
| DELETE | `/api/backup/:filename` | Delete a backup (admin). |
| POST | `/api/backup/upload` | Upload a backup archive to restore from (admin). Raw `application/octet-stream` body, 512 MB limit. |
| GET/POST | `/api/billing/plans` | Service plans with price and number of ONUs; add one. Managers only for adding. |
| PATCH/DELETE | `/api/billing/plans/:id` | Change or delete a plan. A plan in use cannot be deleted. |
| GET | `/api/billing/onus` | All ONUs with customer, router, PPPoE username and plan, and the total per month (managers). |
| POST | `/api/billing/assign` | `{planId, onus: [{oltId, index}]}`: give up to 5000 ONUs a plan, all or none. `planId: null` removes it (managers). |
| GET | `/api/problems` | Unreachable OLTs and ONUs with LOS, weak signal, offline or no power, in the areas of the caller. |
| GET/POST | `/api/jobs` | Beta. Jobs the caller may see (`?mine=1`: own jobs only); create one. |
| GET | `/api/jobs/assignees` | Beta. Who the caller may give a job to. |
| PATCH | `/api/jobs/:id` | Beta. Change a job. |
| POST | `/api/jobs/:id/status` | Beta. `{status, note}`: `in_progress`, `done`, `cancelled` or `assigned` (open again). |
| GET | `/app/nms.apk`, `/app/version.json` | The Android app and its version. No sign-in needed. |

"Managers" of plans are `billing`, `admin` and `SA(HAL)`. Jobs are given by `SA(HAL)`/`admin` (to
technicians and lead technicians) and by `lead-technician` (to technicians).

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
  touches VLANs) to the `admin` / `SA(HAL)` roles.
- A second `authorizeCommand()` check enforces area-based device access for
  non-admin roles (lead-technician/technician/billing), preserving the pre-existing
  multi-technician access model.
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
