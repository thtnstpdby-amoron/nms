# Architecture

## Stack

| Layer | Technology |
|---|---|
| Backend | Node.js, Express 5, a raw `ws` WebSocket server for live state push (not request/response-only REST) |
| Frontend | Vanilla JS SPA (no framework), built with Vite + `vite-plugin-pwa`, hand-rolled hash router and a simple observable store |
| Database | PostgreSQL via `pg`, hand-written schema (no ORM), 21+ tables |
| Device comms | `ssh2` for SSH (primary transport to the OLT CLI), `net-snmp` for SNMP (primary transport for fast status/optical polling) |
| Secondary service | A separate Express 4 app (`api/`) exposing a read-only ONU API for external consumers, run as its own systemd unit |
| Deployment | systemd units + a bash installer targeting Ubuntu Server 24.04 LTS, Caddy for automatic HTTPS |

## Folder layout

```
src/
  config/      constants (ports, intervals)
  data/        oltlist.json / devicelist.json (encrypted credentials at rest)
  db/          schema.sql, pool.js
  devices/     MikroTik router connection manager, store
  olt/         OLT connection manager, store, poll scheduler, stats processor
    ssh/       zteCli.js (command builder/parser), zteConfig.js (plan builder),
               oltSshManager.js (operations), oltSshSession.js (serialized queue)
    vendors/   per-OLT-brand adapters (zte300.js, cdata.js, hioso.js, ...)
  server/      Express app, WebSocket controller, auth middleware
    commands/  one file per WS command group (see API_DOCUMENTATION.md)
    routes/    REST route modules
    wizard/    multi-step registration wizard support
  services/    cross-cutting services: auth, activity log, backups, VLANs,
               notifications, data retention
  scripts/     one-off maintenance scripts
  utils/       crypto, logger, cookies
client/
  js/
    core/      router, store, push setup
    pages/     one file per screen
    components/  reusable UI pieces (cards, data tables, context menus, windows)
    utils/     oltSsh.js (WS request helper), roles.js
  css/
    tokens.css        design tokens (colors, shadows, spacing) — light/dark via
                       a `data-theme` attribute toggle, no separate stylesheets
    base.css          global layout
    components/*.css  per-component styles
api/            separate read-only Express service
installer/      install.sh, systemd units, Caddy template, the `nms` CLI
```

## Why two device transports (SSH + SNMP)

SSH carries the heavier, authoritative work: reading and writing
configuration, since the C300's CLI is the only place that can create,
edit, or remove ONU/profile/VLAN config. SNMP is used for **fast, cheap,
high-frequency polling** of status and optical power — hundreds of ONUs can
be polled quickly over SNMP in a way that would be slow and session-heavy
over SSH. This is a deliberate division already present before this round of
work, not something changed here.

One consequence worth knowing when extending this code: **SSH and SNMP use
different, not-directly-equivalent representations of ONU state.**

- Over SSH, `zteCli.js`'s `parseOnuState()` returns raw `admin`/`omcc`/
  `phase`/`channel` fields straight from `show gpon onu state`. Nothing in
  this codebase has ever assigned these a confirmed online/offline/LOS
  meaning — the comments in the code say so explicitly, and this audit did
  not invent one.
- Over SNMP, `oltStatsProcessor.js` builds a `status` field (defaulting to
  `'unknown'`, never guessed) per ONU, alongside `rxPowerDbm`/`txPowerDbm`/
  `biasCurrentmA`/`voltageV`/`temperatureC`. **This SNMP-derived `status` is
  the only validated online/offline source in the app**, and it's what the
  dashboard, topology view, and the ONU reboot verification step all key
  off. When building a new feature that needs to show "is this ONU up",
  reach for the SNMP path (`store.oltDetails[oltId].onus` on the client,
  fed by the `get-olt-detail` WS command) — not the raw CLI fields.

This distinction drove two decisions this round: the ONU reboot feature
verifies "did the raw CLI snapshot change and return to baseline" rather
than claiming to know what "online" means from CLI fields alone, and the
new PON-port grid shows ONU **counts** per port (from the CLI, which is
fine for "what's provisioned here") rather than an online/offline
breakdown per port (which would require correctly attributing the SNMP
`status` field's indexing to a physical port — not done this round, see
`DEVELOPMENT_REPORT.md`).

## The plan-based configuration pattern

Every OLT-mutating operation (`zteConfig.js`) follows the same shape:

1. **Build a plan** — an ordered list of CLI steps, plus rollback steps
   where meaningful, computed by diffing desired vs. current state. Fields
   are validated with regexes before being interpolated into a CLI string.
2. **Preview** — the plan (not yet executed) is sent to the client so a
   human can see exactly what will run before it runs.
3. **Execute** — steps run through a single serialized SSH session queue per
   OLT (`oltSshSession.js`), so conflicting commands can never run
   concurrently against one OLT.
4. **Record** — every job is written to the durable `olt_config_jobs` table
   (kind, full command list as JSONB, status, failed-step index, saved flag,
   timestamps) — not just an in-memory queue that forgets on restart.
5. **Verify** (where applicable) — e.g. the reboot plan polls the ONU's raw
   state afterward (see above) rather than assuming success.

New OLT-mutating features added this round (VLAN-adjacent metadata aside,
which is deliberately local-only — see below) reuse this exact pipeline
rather than inventing a parallel one.

## Background polling, not request-time polling

`oltPollScheduler.js` is a standing background worker — it is not invoked
from inside an HTTP/WS request handler. It tracks hardware uptime via SNMP
`sysUpTime`, detects unexpected reboots (a drop in uptime) and raises an
"unsaved changes" alert, since RAM-only OLT configuration is lost on an
unexpected reboot. Status/optical/traffic metrics are written to
`olt_onu_metrics` and rolled up hourly into `olt_onu_metrics_hourly`, so
history doesn't grow without bound.

## VLAN database — deliberately not CLI provisioning

The new `vlans` table and `vlanService.js` are **local metadata only**
(friendly names, descriptions, usage tracking) layered on top of VLAN ids
already in use by registered ONUs. Real VLAN provisioning on the OLT already
happens through the existing, hardware-confirmed registration/profile plan
builders and the OLT-facing "VLAN Config" tab in `olt-pon-parameters.js`.
The VLAN Database module does not attempt a second, less-proven path to
provisioning the same thing — it complements the existing CLI-backed VLAN
handling rather than duplicating or racing it.

## Backup & Restore

`backupService.js` shells out to `pg_dump`/`pg_restore`/`tar` (no new
dependency) rather than reimplementing dump/restore logic. Backup listing
reads metadata from the backup archives themselves (`meta.json` inside each
`.backup.tar`), not from a database table — a backup system that depends on
the database you're trying to restore, to find its own backups, would defeat
the point when that database is the thing that's broken. Every restore
takes an automatic "pre-restore safety" backup first, unconditionally, and
replaces the database in one transaction: if anything fails, the current data
stays.

There is one backup system. The `nms backup`, `nms backup list` and
`nms restore` commands (`installer/bin/nms`) call the same service through
`src/cli/backup.js`, and `nms update` makes a backup the same way. `nms restore`
still accepts the `*.sql.gz` files of the old command (database only).

## Database schema

`src/db/schema.sql` is the only file that has to be applied. It contains
everything, can be run again at any time, and is run by the installer, by
`nms update` and after a restore. The dated files in `src/db/migrations/` are a
record of single changes with their rollback scripts; no program runs them.

### The ODP of a client and of its ONU

Both rows store an ODP (`ftth_customers.odp_id`, `onus.odp_id`), because an ONU
may have no client and a client may have no ONU yet. While they belong together,
database triggers keep the two equal: the one that is changed or cleared last
wins. An ONU that is taken away from its client leaves the ODP.

### Which OLT a box belongs to

An area, OTB, ODPD or ODC may have no `olt_id`. The database functions
`ftth_odp_olts`, `ftth_odc_olts` and `ftth_otb_olts` then work it out: from the
clients and ONUs on the ODPs behind the box. So one ODC can serve several OLTs,
and a box becomes free again when its last client is gone. A set `olt_id` is
added to that list. This decides only the OLT, not who sees the box.

### POP areas and areas of the map

`areas` are the POP areas: users, OLTs and routers belong to them. `olt_areas`
are the areas of the map (a village or a street). Each belongs to one POP area:
that of its OLT, else `pop_area_id`, set on the page **POP areas**. This decides
who sees a box (`src/services/popScope.js`); without a POP area only SA(HAL)
does. A pole or closure without an area got that of the nearest ODC or ODP. A
cable is visible to the POP areas of both ends. New links between two POP areas
are refused; the page lists those that exist already.

### Cables, cores and ports

`ftth_cables` is the cable: two ends and its way, a list of points, each on a
pole or a turning point. `ftth_cores` are its cores: number, colour, tube (12
cores each), and both ends, or a core of another cable it is joined to. A drop
core is a cable with one core. When a pole moves, the cables on it move too.
`odps` has `odc_id` or `parent_odp_id` (behind another ODP) and `feed_port`.

`src/services/cableRoutes.js` suggests the ways: first along existing cables,
then from pole to pole, then straight. Poles within 10 m of an imported line
become part of it, until somebody corrects the line (`path_edited`).
`src/services/cableService.js` does the rest.

Closures, poles, servers and cable slack are rows of `ftth_points`; cables are
rows of `ftth_cables`. `src/services/kmlReader.js` reads KMZ/KML files and
`src/services/kmzImportService.js` turns them into boxes, points and cables.
It reads only the name of an object and the four lines at the top of its
description. Ports, splitters and cores are not in these files and are not guessed.

## Sign-in sessions

Browser sessions live in memory for 12 hours. The Android app sends
`client: "android"` when it signs in and gets a session that is also stored in
`app_sessions` (only a hash of the token), because it has to receive alerts
across server restarts. It ends after 30 days without use, on sign-out, when the
password is changed or when the user is deleted. An app connection with
`?mode=alerts` receives only the notification messages.

## Security model

- OLT/router credentials are encrypted at rest (AES-256-GCM,
  `src/utils/crypto.js`) using `CREDENTIAL_ENCRYPTION_KEY`; the app refuses
  to start without that key set, rather than silently falling back to
  plaintext.
- Session auth + login rate limiting (`authMiddleware.js`,
  `loginThrottle.js`).
- Area-based access control restricts all roles except SA(HAL) to devices in their
  assigned areas (`authorizeCommand()` in `wsController.js`).
- Every admin-performed sensitive action is audit-logged with secrets
  redacted before the log entry is written.
- PPPoE and other secrets are masked in both the UI and the job/audit
  history.
