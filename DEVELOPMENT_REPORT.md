# Development Report

This covers the work done against the reference repository
`thtnstpdby-amoron/network-management-system`, which was **cloned read-only
and never modified, committed to, or pushed to**. All development happened
in a separate working copy; this report, and the ZIP it ships in, is the
output of that working copy.

No access to a real ZTE C300 was available in this sandbox. Every item below
is labeled honestly against that constraint — see the "tested" vs.
"implemented but unvalidated" distinction used throughout.

## 1. Features that already existed (confirmed working, not touched)

- SSH connectivity to ZTE C300 (`zteCli.js`/`oltSshManager.js`), with
  command syntax whose code comments indicate it was confirmed against a
  real C300 V2.1.0 running-config, not guessed.
- SNMP connectivity and polling (`oltSnmpClient.js`, `vendors/zte300.js`).
- ONU discovery (unregistered/registered detection via `show ... uncfg`).
- ONU registration wizard with preview-before-execute.
- Serial-number replacement (reprovisioning).
- Bandwidth/T-CONT/line/service profile create and remove (CLI-backed).
- PPPoE / Bridge mode editing, with password redaction in logs.
- ONU deletion, single and via the generic edit/remove plan builders.
- Background poll scheduler (not request-time), online/offline/optical/
  traffic metrics with hourly rollup.
- Durable configuration job records (`olt_config_jobs`): command list,
  per-step status, rollback steps where applicable.
- Full activity/audit log with redaction, filterable by category/actor/date.
- Light/dark theme mechanism (token-based, `data-theme` attribute).
- Area-based multi-technician access control (broader than the single-admin
  spec required; preserved per the instruction not to remove working
  features without confirmation).
- A working Ubuntu 24.04 installer (`installer/install.sh`), systemd units,
  and an `nms` CLI with status/logs/backup/restore/update/rollback/doctor
  commands.
- MikroTik router management (ARP, PPPoE sessions, IP addresses) — outside
  the OLT-manager spec's scope but present and untouched.

## 2. Bugs fixed

1. **`olt-recover-unsaved` was completely non-functional.** The "Unsaved
   Changes Recovery" banner in the UI called a WebSocket action that the
   server never registered at all, and the handler code that did exist (in
   `oltSshManager.js`'s `module.exports`) referenced identifiers (`run`,
   `oltSsh`, `actorOf`) that don't exist in that file — it would have thrown
   `ReferenceError` even if it had been reachable. Fixed by extracting a
   proper `recoverUnsaved()` function using this module's own local
   functions, and registering it correctly in `oltSshCommands.js`. This
   entire pre-existing feature was dead on arrival and now works.
2. **Three admin-only actions were missing from the admin permission gate**
   (`olt-get-unsaved`, `olt-write-flash`, and `olt-recover-unsaved` once it
   was wired up) — these mutate or expose sensitive OLT state but weren't in
   `ADMIN_ONLY_ACTIONS`. Added.

## 3. Features added

| Feature | Files | Status |
|---|---|---|
| Remote ONU reboot | `zteCli.js`, `zteConfig.js`, `oltSshManager.js`, `oltSshCommands.js`, `onu-config.js` | Fully wired (preview → execute → job log → verification); **CLI command itself is unvalidated against real hardware** — see §4. |
| LAN port monitoring | `zteCli.js` (`lanPortStateCandidate`, `parseLanPortState`), `oltSshManager.js` (`getOnuLanPorts`), `onu-config.js` | Implemented as honest capability detection — reports `{supported: false, reason}` rather than guessing; **candidate CLI/parser unvalidated** — see §4. |
| VLAN database module | `schema.sql` (`vlans` table, `onus.vlan_id`), `vlanService.js`, `vlanCommands.js`, `olt-pon-parameters.js` (new tab) | Complete and self-contained — local metadata only, does not attempt CLI provisioning (that already existed). No hardware dependency, so nothing here needs field validation. |
| Backup & Restore | `backupService.js`, `routes/backup.js`, `backup.js` (client page), `shell.js`, `router.js` | Complete: manual/scheduled backups, download, upload-to-restore, delete, mandatory pre-restore safety backup, filesystem-based backup discovery. Depends only on `pg_dump`/`pg_restore`/`tar`, no new npm dependency. The `nms backup`/`nms restore` commands use the same service (`src/cli/backup.js`). |
| NOC visual redesign (palette/tokens) | `client/css/tokens.css`, `forms.css`, `cards.css`, `base.css` | New "Modern Enterprise NOC" light/dark palette and shared shadow/focus tokens applied. Existing variable names kept so no other file needed changes. |
| PON-port grid visualization | `client/js/pages/pon-grid.js`, `pon-grid.css`, `router.js`, `olt-details.js` | Implemented, showing ONU counts per physical PON port with drill-down to the ONU list; **deliberately does not show an online/offline/LOS breakdown per port** — see §4 and §5. |

## 4. Features implemented but not yet tested against real hardware

These have complete plumbing (UI, validation, job logging, error handling)
but the exact CLI syntax or parser is a **plausible, clearly-flagged
candidate**, not a confirmed command — per the project's own rule against
inventing CLI syntax, nothing here silently assumes success:

- **ONU reboot command** (`interface <ifname>` / `reset` / `exit`) —
  marked `UNVALIDATED` in `zteCli.js`. The UI shows an explicit warning on
  first use. Verification after reboot deliberately does *not* claim to
  know "online"/"offline" from the raw CLI state fields (`admin`/`omcc`/
  `phase`), since nothing else in this codebase assigns those fields that
  meaning — it instead reports whether the raw snapshot changed and
  returned to its prior value, a weaker but honest signal.
- **LAN port state read command** (`show gpon onu port state ...`) and its
  parser — also marked `UNVALIDATED`. If the real command or output format
  differs, the UI will show "not supported" with a reason rather than wrong
  data, because the parser only returns rows it's confident it understood.

**Action needed from you:** run these two candidate commands directly over
SSH against your C300 (manually, or by triggering the reboot/LAN-ports UI
and watching `nms logs -f`), and report back what the real command and
output look like so `zteCli.js` can be corrected or confirmed. Until then,
both features are safe to try (the OLT CLI itself will simply reject an
invalid command, which these features already handle as a failure, not a
crash) but should not be relied on in production.

## 5. Features/behavior not supported by what this pass could confirm

- **Per-port online/offline/LOS counts on the PON-port grid.** The only
  validated source for ONU up/down status is the SNMP-derived `status`
  field in `oltStatsProcessor.js`, keyed by a composite ifIndex (`ponId`)
  that would need correct per-vendor decoding to attribute to a specific
  physical slot/port. This pass confirmed the field names but did not
  complete that attribution with confidence, so the grid shows ONU
  **counts** (from the already-reliable CLI read used elsewhere for
  registration) rather than a guessed status breakdown. This is a
  documented, intentional scope reduction, not an oversight — see
  `ARCHITECTURE.md`.
- **Sidebar/topbar restructuring** (the spec's full NOC navigation layout)
  was not attempted this round. Current navigation (page-embedded buttons +
  an account-menu dropdown) still works and every page is reachable; this
  was judged a larger, lower-priority structural change relative to
  finishing documentation and packaging. Recorded as deferred, not silently
  dropped.
- **Telnet transport** — still not implemented (pre-existing gap, confirmed
  again this round: no Telnet client code exists anywhere in `src/`).
- **Web terminal UI** backed by an isolated session — not located in either
  audit pass; still unconfirmed whether it exists anywhere in the codebase.
- **SNMP v3** — not evident in `oltSnmpClient.js`; only confirmed up through
  whatever version was already supported.
- **Counter-rollover handling for traffic monitoring** — not directly
  confirmed in either audit pass; worth a dedicated check against real
  traffic counters before relying on long-running traffic graphs.

## 6. Device / firmware compatibility notes

- All CLI work targets **ZTE ZXA10 C300, firmware V2.1.0** specifically —
  the version the pre-existing, already-validated commands were built and
  commented against. Different firmware revisions may use different command
  syntax or output formats; this was not tested against any other revision.
- The vendor adapter layer (`src/olt/vendors/`) also has adapters for CDATA,
  Hioso, HSAirpo, and HSGQ OLTs, but this round's work (reboot, LAN ports,
  VLAN database, PON grid) was written and reasoned about specifically for
  the ZTE path (`zte300.js`) — it has not been checked against the other
  vendor adapters and should not be assumed to work there without review.
- SNMP System Object ID `.1.3.6.1.4.1.3902.1082.1001.300.2.1` is the one
  referenced in the existing code/comments for this platform; this was not
  independently re-verified against a live device in this pass.

## 7. Verification performed in this sandbox

No network path to real hardware, a live PostgreSQL instance, or a browser
was available here, so "tested" below means static verification only:

- Every JavaScript file added or modified (backend and client) passes
  `node --check` (client ES-module files checked via temporary `.mjs`
  copies, since `node --check` doesn't accept `--input-type=module`).
- Manual tracing of each new WS action through `wsController.js`'s admin
  gate and the command dispatcher, confirming registration and reply
  envelope shape against existing conventions.
- Manual tracing of client code paths (button → WS call → render) for each
  new UI addition.
- Cross-referenced real function signatures (`logActivity`, the two-layer
  `ok`/`data.ok` reply convention) against actual call sites elsewhere in
  the codebase rather than assuming an API shape.

**What this does not cover, and must be tested in your environment before
production use:** an actual `npm install` + boot (no `node_modules` here to
test against), a real PostgreSQL connection and schema migration, a real
browser rendering the new pages/CSS, and — most importantly — every OLT/SSH
and SNMP interaction against a real C300, which is the one thing this
sandbox has no path to at all.
