# Installation (Ubuntu Server 24.04 LTS)

This covers a fresh install from this ZIP. The installer is interactive and
handles system packages, PostgreSQL, Node.js, systemd services, and an
automatic-HTTPS reverse proxy (Caddy) for you.

## Requirements

- A fresh or dedicated Ubuntu 24.04 LTS server (the installer refuses to run
  on anything without `apt-get`).
- Root access (`sudo`).
- A domain name pointed at the server, **if** you want the installer's
  automatic HTTPS via Caddy. You can skip this and front the app with your
  own reverse proxy instead — see "Installing without Caddy" below.
- Outbound internet access during install (to fetch Node.js, PostgreSQL, and
  Caddy packages from their official repositories).
- Network reachability from this server to your ZTE C300 OLT(s) over SSH
  (and SNMP, if you use SNMP-based polling).

## Standard install

1. Copy the ZIP to the server and extract it:

   ```bash
   unzip zte-c300-olt-manager.zip -d /tmp/nms-install
   cd /tmp/nms-install
   ```

2. Run the installer as root:

   ```bash
   sudo bash installer/install.sh
   ```

3. Answer its two prompts:
   - **Domain name** — e.g. `nms.yourisp.net`. Required; Caddy uses it to
     request a Let's Encrypt certificate automatically. DNS for this domain
     must already point at the server before you run the installer, or
     certificate issuance will fail.
   - **Port for the API** — defaults to `4001`. This is the separate
     read-only ONU API (`api/`), used by external consumers; press Enter to
     accept the default unless something else on the server already uses
     that port.

4. The installer will, in order:
   - Install `curl`, `gnupg`, `openssl` and friends via `apt-get`.
   - Install Node.js LTS (skipped if already present).
   - Install PostgreSQL.
   - Install Caddy for automatic HTTPS.
   - Create a dedicated `nms` system user (no login shell).
   - Copy the application into `/opt/nms`, owned by that user.
   - Run `npm ci --omit=dev` for both the main app and the `api/` service.
   - Create the `nms` Postgres role and `nms` database, and load
     `src/db/schema.sql` into it.
   - Generate a `CREDENTIAL_ENCRYPTION_KEY`, an `INTERNAL_API_KEY`, and VAPID
     keys (for push notifications), and write them into
     `/opt/nms/.env.production` (mode `600`, owned by `nms`).
   - Install and enable the `nms` and `nms-api` systemd services, and start
     them.
   - Write `/etc/caddy/Caddyfile` from `installer/proxy/Caddyfile.template`
     and restart Caddy.
   - Install the `nms` CLI helper to `/usr/local/bin/nms`.

5. When it finishes, it prints:
   - The setup URL (`https://<your-domain>/setup`) — **open this first**. It
     creates the one-and-only initial admin account and only works once.
   - The API port and the generated `INTERNAL_API_KEY` (save this now — it's
     shown again later with `nms api-key show`, but it's not re-generated for
     you).

6. Log in at `https://<your-domain>/` with the admin account you just
   created, and go to **OLT management** to add your first C300 (hostname/IP,
   SSH credentials, SNMP community if you use it).

## Installing without Caddy / without a public domain

If you'd rather front this with your own nginx/Caddy/HAProxy, or you're
running it on a private network with no public DNS:

- The installer still needs *a* domain name value to proceed (it's used only
  to generate the Caddyfile and the VAPID subject email) — you can give it an
  internal hostname or a placeholder like `nms.local`; Caddy's automatic TLS
  will simply fail quietly for a non-resolvable name, which is fine if you
  don't intend to use Caddy at all.
- The app itself listens on `0.0.0.0:8081` by default (see
  `src/config/constants.js`) regardless of Caddy. Point your own reverse
  proxy at `127.0.0.1:8081` for the main app and `127.0.0.1:<API_PORT>` for
  the read-only API.
- You can skip Caddy's restart failing silently by just ignoring that step —
  it does not block the rest of the install.

## Upgrading later

The `nms` CLI (installed to `/usr/local/bin/nms`) includes `nms update`,
which pulls a new release **from a configured GitHub repository's Releases**
and performs a backup-then-swap upgrade with automatic rollback on failure
(`nms rollback`). This mechanism is pre-existing and unrelated to how this
ZIP itself was produced — it's how the *installed* application updates
itself later, if you choose to publish releases of your own fork to GitHub
and set `NMS_REPO_OWNER`/`NMS_REPO_NAME` accordingly. If you don't use GitHub
releases for your deployment, ignore `nms update` and redeploy by replacing
`/opt/nms` with a newer ZIP's contents by hand (keep `.env.production`, the
`backups/` directory and `src/data/`, which holds the OLT and router lists).
Then run `npm ci --omit=dev`, apply `src/db/schema.sql` (it can be run again
safely) and restart the service.

### Updating from the web page or the app

SA(HAL) can install a new release without a terminal: **Server Update** in the
web menu, or **More > Server update** in the app. Turn it on once, as root:

```bash
nms web-update on       # new installs have it on already
nms web-update off      # turns it off again
```

An older installation needs `nms update` in a terminal one last time, then
`nms web-update on`. How it works is in `installer/README.md`.

## Verifying the install

```bash
nms status     # service health + DB connectivity
nms doctor     # deeper check: required files, permissions, disk space
nms version    # currently installed version tag
```

See `TROUBLESHOOTING.md` if any of these come back unhealthy.

## New client installations (ZTE OLT)

Do this once, as SA(HAL), under **Service Plans**:

1. Add a **registration profile**: the upload, download and VLAN profile names of the OLT.
2. Edit each plan and choose its registration profile.

Then for every new client:

1. Add the client: OLT, ODP, plan and **PPPoE login**. Put the pin on the house, if known.
2. Give a job of the kind **New installation** to the technicians.
3. At the house the team connects the ONU, opens the job, sets the place on the
   map and presses **Register ONU**. They choose the serial number that is on the sticker.
4. SA(HAL) gets a message. Press **Save to flash** on the OLT page: before that,
   the registration is lost when the OLT restarts.

The team can only do this while the job is open. ONUs that are not ZTE do not
get the PPPoE login from the OLT: it is set on the ONU itself. OLTs of other
makes register an ONU by themselves; choose the device in the client form.

When an ONU is deleted here (**Delete ONU**), its client stays on the ODP but has
no ONU any more. **Alerts** shows "Client without an ONU" until the client gets a
new one, stops the service or is deleted. An ONU deleted directly on the OLT is
not taken off its client: that can also be a restart with unsaved changes.
