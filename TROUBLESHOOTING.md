# Troubleshooting

## Service won't start / `nms status` shows it down

```bash
nms logs -f          # main app logs, follow
nms logs api -f       # read-only API logs, follow
nms doctor            # checks Node version, service state, DB reachability, required files
```

Common causes:

- **`CREDENTIAL_ENCRYPTION_KEY` missing or empty** — the app refuses to
  start without it. Check `/opt/nms/.env.production`. If this file was hand
  copied between machines, make sure the key came with it — a different key
  makes every stored OLT/router credential unreadable.
- **Database unreachable** — `nms doctor` prints "Database reachable: NO" if
  `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_PASSWORD` are wrong or PostgreSQL isn't
  running (`systemctl status postgresql`).
- **Port already in use** — the main app listens on `0.0.0.0:8081` (see
  `src/config/constants.js`); the API listens on whatever you set for
  `API_PORT`/`ONU_API_PORT`. `ss -ltnp | grep 8081` to check for a conflict.

## Can't reach the app over HTTPS

- Confirm DNS for your domain actually resolves to the server
  (`dig +short your-domain`) — Caddy can't issue a certificate otherwise.
- `systemctl status caddy` and `journalctl -u caddy -n 50` for certificate
  errors.
- If you're not using Caddy (see "Installing without Caddy" in
  `INSTALLATION.md`), confirm your own reverse proxy is pointed at
  `127.0.0.1:8081`.

## `/setup` says setup is already complete, but I need to reset the admin account

`/setup/create-admin` disables itself once any admin user exists, by design
(it's meant to run exactly once). To create a fresh admin or reset a
forgotten password instead:

```bash
nms create-admin
# or
nms reset-password <username>
```

## OLT connection fails ("SSH connection failed", "SNMP timeout")

1. Confirm the server can reach the OLT at all: `nc -zv <olt-ip> 22` (SSH)
   or check SNMP with `snmpget` if you have `snmp-utils` installed.
2. Double-check the SSH username/password and SNMP community/version stored
   for that OLT (edit the OLT entry in the UI — credentials are never shown
   back in plaintext once saved, only re-enterable).
3. Check `nms logs -f` while attempting the connection — `oltSshManager.js`
   and `oltSnmpClient.js` log the underlying error (auth failure, timeout,
   connection refused) rather than swallowing it.
4. If the OLT's SSH server uses older key-exchange/cipher algorithms than
   modern `ssh2` defaults, confirm `oltSshManager.js`'s legacy-algorithm
   support list actually matches what your specific C300 firmware offers —
   this was built for V2.1.0 behavior and hasn't been verified against every
   possible firmware revision.

## A feature says "unsupported" or shows a warning instead of data

This is very likely intentional, not a bug. Several features in this build
use honest capability detection rather than guessing:

- **LAN port monitoring** returns `{supported: false, reason: ...}` if the
  OLT rejects the candidate CLI command or the output doesn't match the
  expected format. The reason string tells you which of the two happened.
- **ONU reboot** always shows a warning that the command is unvalidated on
  your hardware, and reports a weaker "changed, then returned to baseline"
  verification rather than claiming to know the ONU is "online" — see
  `ARCHITECTURE.md` for why.
- **PON-port grid** shows ONU counts per port, not online/offline/LOS counts
  per port, for the same reason.

If you confirm the underlying CLI command works correctly against your real
C300 (or find the correct one), see `DEVELOPMENT_REPORT.md` for exactly
which commands need that confirmation, and update the `UNVALIDATED` comments
in `src/olt/ssh/zteCli.js` accordingly once you have.

## Backup / restore problems

- **`nms backup` still writes `.sql.gz` files** — the command is a copy outside
  the installation folder, and older versions did not refresh it. Do it once,
  later updates do it themselves:
  `sudo install -m 755 /opt/nms/installer/bin/nms /usr/local/bin/nms`
- **"The restore was stopped and the database was left as it was"** — nothing
  was changed. The text after "Reason" is the message of PostgreSQL.

- **"pg_dump: command not found"** — install `postgresql-client` (on Ubuntu,
  the standard installer already pulls in `postgresql-contrib`, which
  includes the client tools; a manually-provisioned Postgres host might not
  have them).
- **Restore fails partway through** — the automatic pre-restore safety
  backup is always taken first (visible in the backup list as kind
  "pre-restore-safety"), so you can restore back to the state right before
  the failed attempt.
- **Backups page shows nothing after a restore** — backup listing reads the
  backup files themselves from `BACKUP_DIR`, not a database table, so a
  restore that replaces the database doesn't erase the list. If it's empty,
  check `BACKUP_DIR` actually points where you expect
  (`nms env` doesn't currently print this — check `.env.production`
  directly).

## Push notifications don't arrive

VAPID keys (`VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`/`VAPID_SUBJECT`) must all
be set, and the subject must be a valid `mailto:` address. If they're unset,
push is silently disabled rather than erroring — check
`.env.production` first.

## Where to look next

If something isn't covered here, the most useful first step is almost always
`nms logs -f` (or `nms logs api -f`) while reproducing the problem — the
backend logs the specific OLT/CLI/SNMP error rather than a generic failure
message in nearly every code path touched or added this round.

## The map is empty for a user after an update (v2.4.0 and later)

Every area of the map belongs to a POP area, and a user sees only the own ones.
Areas of an OLT have the POP area of that OLT already. The others are seen only by SA(HAL)
until they are assigned: **POP areas** in the menu, part "Areas of the map".

## The update from the web page does not run

- "Updating from here is not turned on": run `nms web-update on` on the server, as root.
- "The update service of the server did not react": run `systemctl status nms-update.path`, then `nms web-update on` again.
- `Error: write EPIPE` in the last lines (v2.3.4 to v2.3.6): the updater itself has this fault. Run `nms update` in the terminal of the server once and choose the newest version. After that, updating from the page works.
- "GitHub does not answer": the server needs internet access to `api.github.com`.
- "The old version runs again": the new version did not start. The page shows the last lines; all of it is in `/var/lib/nms-update/update.log`.
