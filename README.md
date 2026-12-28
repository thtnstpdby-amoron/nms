# NMS (Network Management System)

A network management system (NMS) for ZTE ZXA10 C300 GPON OLTs, plus MikroTik
router management, built for a single-administrator ISP operations team.

This is a working application, not a prototype: it connects to real OLTs over
SSH and SNMP, discovers and registers ONUs, manages bandwidth/VLAN/PPPoE
configuration, polls live status in the background, and keeps a durable audit
trail and job history of every configuration change it makes.

## What it does

- **OLT connectivity** — SSH (primary) and SNMP (status/optical polling) to
  ZTE C300 OLTs running firmware V2.1.0. See `ARCHITECTURE.md` for how the two
  transports divide responsibilities.
- **ONU lifecycle** — discovery of unregistered ONUs, a guided registration
  wizard (preview before execute), serial-number replacement, PPPoE/Bridge
  mode editing, bandwidth/profile assignment, remote reboot, and deletion —
  all built on a plan-preview-execute-verify pattern so nothing is applied to
  the OLT without a dry-run step first.
- **Monitoring** — online/offline/LOS status, optical RX/TX power, traffic
  counters, and (where the firmware exposes it) LAN port state, backed by a
  background poll scheduler (not request-time polling) and an hourly metrics
  rollup so history doesn't grow unbounded.
- **VLAN management** — a VLAN database for naming/describing VLAN ids in use,
  alongside the OLT-facing VLAN CRUD that already existed.
- **Configuration Jobs** — every OLT write goes through a durable job record
  (`olt_config_jobs`): full command list, step-by-step status, and rollback
  steps where applicable.
- **Backup & Restore** — on-demand or scheduled database + device-list
  backups, downloadable, restorable with a mandatory automatic safety backup
  taken first.
- **Audit log** — every administrative action, who did it, and when — with
  passwords redacted before anything is written to the log.
- **Light/dark mode**, a token-based design system, and (new this round) a
  "Modern Enterprise NOC" visual palette plus a PON-port grid view.
- **MikroTik router management** (pre-existing, broader than the original
  spec asked for) — ARP tables, PPPoE session management, IP address
  management.

## What it deliberately does *not* claim

Some ZTE C300 behavior cannot be confirmed without a live device, and this
project does not fake or guess at that boundary. See
`DEVELOPMENT_REPORT.md` for the full, itemized list, but in short:

- The ONU reboot CLI command is implemented and wired end-to-end, but is
  marked `UNVALIDATED` until it's been run against a real C300 — see that
  file's comments and the in-app warning on the Reboot button.
- LAN port monitoring uses honest capability detection: if the OLT rejects
  the candidate CLI read, or the output doesn't match the expected shape, the
  UI says so explicitly rather than showing blank or invented rows.
- The PON-port grid shows real provisioned-ONU counts per port; it does not
  claim an online/offline/LOS breakdown per port, because that would require
  attributing an SNMP status field whose indexing this pass didn't have a
  chance to fully verify per-vendor (see `DEVELOPMENT_REPORT.md`).

## Quick start

See `INSTALLATION.md` for a full walkthrough. In short, on a fresh Ubuntu
24.04 LTS server:

```bash
unzip zte-c300-olt-manager.zip -d /tmp/nms-install
cd /tmp/nms-install
sudo bash installer/install.sh
```

The installer asks for a domain name (for automatic HTTPS via Caddy), sets up
PostgreSQL, Node.js, the systemd services, and prints an admin setup URL when
it's done.

## Documentation

- `INSTALLATION.md` — step-by-step install on Ubuntu 24.04 LTS
- `CONFIGURATION.md` — every environment variable, what it does, and how to
  generate the secrets the app needs
- `API_DOCUMENTATION.md` — REST routes and the WebSocket command protocol
- `ARCHITECTURE.md` — how the pieces fit together, and why
- `TROUBLESHOOTING.md` — common failure modes and what to check
- `android/README.md` — the Android app: how to build it and what each role sees
- `DEVELOPMENT_REPORT.md` — exactly what existed before this round, what was
  fixed, what was added, what's been verified, and what still needs your
  hardware to confirm

## A note on provenance

This codebase was audited and extended from a reference repository
(`thtnstpdby-amoron/network-management-system`) that was **never modified**
during this work — it was cloned read-only for reference only. All
development happened in a separate working copy, and this ZIP is the result
of that work, not a checkout of the original repository.
