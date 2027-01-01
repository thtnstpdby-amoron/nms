CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    role VARCHAR(16) NOT NULL DEFAULT 'admin'
);

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS role VARCHAR(32) NOT NULL DEFAULT 'admin';

ALTER TABLE users
    ALTER COLUMN role TYPE VARCHAR(32);


DO $$
DECLARE
    promoted_id INTEGER;
    noc_count INTEGER;
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'is_noc'
    ) THEN
        SELECT COUNT(*) INTO noc_count FROM users WHERE role = 'admin' AND is_noc = TRUE;

        IF noc_count > 0 THEN
            SELECT id INTO promoted_id
            FROM users WHERE role = 'admin' AND is_noc = TRUE
            ORDER BY id ASC LIMIT 1;

            UPDATE users SET role = 'SA(HAL)' WHERE id = promoted_id;

            IF noc_count > 1 THEN
                RAISE NOTICE 'SA(HAL) migration: % admins had is_noc=TRUE; only user id % was promoted to SA(HAL). Review the rest manually.', noc_count, promoted_id;
            ELSE
                RAISE NOTICE 'SA(HAL) migration: user id % promoted to SA(HAL).', promoted_id;
            END IF;
        ELSE
            RAISE NOTICE 'SA(HAL) migration: no is_noc admin found -- no automatic promotion. Create/promote a SA(HAL) account manually.';
        END IF;

        ALTER TABLE users DROP COLUMN is_noc;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS areas (
    id SERIAL PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_areas (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    area_id INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, area_id)
);

CREATE TABLE IF NOT EXISTS system_metrics (
    id BIGSERIAL PRIMARY KEY,
    router_id TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    cpu INTEGER,
    mem INTEGER
);

CREATE INDEX IF NOT EXISTS idx_system_metrics_lookup
    ON system_metrics (router_id, recorded_at);

CREATE TABLE IF NOT EXISTS interface_metrics (
    id BIGSERIAL PRIMARY KEY,
    router_id TEXT NOT NULL,
    interface_name TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rx_speed REAL,
    tx_speed REAL
);

ALTER TABLE interface_metrics
    ALTER COLUMN rx_speed TYPE REAL;

ALTER TABLE interface_metrics
    ALTER COLUMN tx_speed TYPE REAL;

CREATE INDEX IF NOT EXISTS idx_interface_metrics_lookup
    ON interface_metrics (router_id, interface_name, recorded_at);


CREATE TABLE IF NOT EXISTS interface_metrics_hourly (
    id BIGSERIAL PRIMARY KEY,
    router_id TEXT NOT NULL,
    interface_name TEXT NOT NULL,
    bucket_at TIMESTAMPTZ NOT NULL,
    rx_speed REAL,
    tx_speed REAL,
    UNIQUE (router_id, interface_name, bucket_at)
);

CREATE INDEX IF NOT EXISTS idx_interface_metrics_hourly_lookup
    ON interface_metrics_hourly (router_id, interface_name, bucket_at);

CREATE TABLE IF NOT EXISTS system_alerts (
    id BIGSERIAL PRIMARY KEY,
    router_id TEXT,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    read BOOLEAN DEFAULT FALSE,
    device_type TEXT,
    device_id TEXT,
    device_name TEXT,
    category TEXT
);

ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS device_type TEXT;
ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS device_id TEXT;
ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS device_name TEXT;
ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS category TEXT;

ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS area TEXT;

UPDATE system_alerts
SET device_type = 'router', device_id = router_id
WHERE device_type IS NULL AND router_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_system_alerts_device
    ON system_alerts (device_type, device_id, created_at);

CREATE INDEX IF NOT EXISTS idx_system_alerts_area
    ON system_alerts (area, created_at);


ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS downtime_ms BIGINT;


ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS occurred_at TIMESTAMPTZ;

-- The client whose ONU was deleted (category ONU_DELETED). The other alerts find their client through the device.
ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS customer_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_system_alerts_unresolved
    ON system_alerts (device_type, device_id, category) WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS activity_log (
    id BIGSERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    category TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,

    actor_id INTEGER,
    actor_username TEXT,
    actor_role TEXT,

    target_type TEXT,
    target_id TEXT,

    detail JSONB,

    ip_address TEXT
);

CREATE INDEX IF NOT EXISTS idx_activity_log_created_at
    ON activity_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_log_category
    ON activity_log (category);

CREATE INDEX IF NOT EXISTS idx_activity_log_action
    ON activity_log (action);

CREATE INDEX IF NOT EXISTS idx_activity_log_status
    ON activity_log (status);

CREATE INDEX IF NOT EXISTS idx_activity_log_actor
    ON activity_log (actor_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id SERIAL PRIMARY KEY,
    endpoint TEXT UNIQUE NOT NULL,
    keys JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;


CREATE TABLE IF NOT EXISTS olt_onu_metrics (
    id BIGSERIAL PRIMARY KEY,
    olt_id TEXT NOT NULL,
    onu_index TEXT NOT NULL,
    serial TEXT,
    status TEXT NOT NULL,
    rx_power_dbm REAL,
    distance_meters REAL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE olt_onu_metrics
    ALTER COLUMN rx_power_dbm TYPE REAL;

ALTER TABLE olt_onu_metrics
    ALTER COLUMN distance_meters TYPE REAL;

CREATE INDEX IF NOT EXISTS idx_olt_onu_metrics_olt_recorded
    ON olt_onu_metrics (olt_id, recorded_at);

CREATE INDEX IF NOT EXISTS idx_olt_onu_metrics_onu
    ON olt_onu_metrics (olt_id, onu_index, recorded_at);


CREATE TABLE IF NOT EXISTS olt_onu_metrics_hourly (
    id BIGSERIAL PRIMARY KEY,
    olt_id TEXT NOT NULL,
    onu_index TEXT NOT NULL,
    bucket_at TIMESTAMPTZ NOT NULL,
    rx_power_dbm REAL,
    UNIQUE (olt_id, onu_index, bucket_at)
);

CREATE INDEX IF NOT EXISTS idx_olt_onu_metrics_hourly_lookup
    ON olt_onu_metrics_hourly (olt_id, onu_index, bucket_at);



CREATE TABLE IF NOT EXISTS olt_areas (
    id SERIAL PRIMARY KEY,
    olt_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (olt_id, name)
);

CREATE INDEX IF NOT EXISTS idx_olt_areas_olt_id
    ON olt_areas (olt_id);


CREATE TABLE IF NOT EXISTS odps (
    id SERIAL PRIMARY KEY,
    area_id INTEGER NOT NULL REFERENCES olt_areas(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    splitter_ports INTEGER CHECK (splitter_ports IS NULL OR splitter_ports IN (2, 4, 8, 16, 32, 64)),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (area_id, name)
);

ALTER TABLE odps ADD COLUMN IF NOT EXISTS splitter_ports INTEGER
    CHECK (splitter_ports IS NULL OR splitter_ports IN (2, 4, 8, 16, 32, 64));

CREATE INDEX IF NOT EXISTS idx_odps_area_id
    ON odps (area_id);


CREATE TABLE IF NOT EXISTS onus (
    id SERIAL PRIMARY KEY,
    olt_id TEXT NOT NULL,
    onu_index TEXT NOT NULL,
    odp_id INTEGER REFERENCES odps(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (olt_id, onu_index)
);

CREATE INDEX IF NOT EXISTS idx_onus_olt_id
    ON onus (olt_id);

CREATE INDEX IF NOT EXISTS idx_onus_odp_id
    ON onus (odp_id);

CREATE TABLE IF NOT EXISTS olt_router_links (
    olt_id TEXT NOT NULL,
    router_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (olt_id, router_id)
);

CREATE INDEX IF NOT EXISTS idx_olt_router_links_router
    ON olt_router_links (router_id);


ALTER TABLE onus
    ADD COLUMN IF NOT EXISTS pppoe_router_id TEXT;

ALTER TABLE onus
    ADD COLUMN IF NOT EXISTS pppoe_username TEXT;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'onus' AND column_name = 'mac_source'
    ) THEN
        ALTER TABLE onus RENAME COLUMN mac_source TO pppoe_mac_source;
        ALTER TABLE onus RENAME COLUMN mac_confidence TO pppoe_mac_confidence;
        ALTER TABLE onus RENAME COLUMN mac_updated_at TO pppoe_mac_updated_at;
    END IF;
END $$;

ALTER TABLE onus ADD COLUMN IF NOT EXISTS pppoe_mac_source TEXT;
ALTER TABLE onus ADD COLUMN IF NOT EXISTS pppoe_mac_confidence TEXT;
ALTER TABLE onus ADD COLUMN IF NOT EXISTS pppoe_mac_updated_at TIMESTAMPTZ;

ALTER TABLE onus ADD COLUMN IF NOT EXISTS arp_router_id TEXT;
ALTER TABLE onus ADD COLUMN IF NOT EXISTS arp_ip TEXT;
ALTER TABLE onus ADD COLUMN IF NOT EXISTS arp_mac_source TEXT;
ALTER TABLE onus ADD COLUMN IF NOT EXISTS arp_mac_confidence TEXT;
ALTER TABLE onus ADD COLUMN IF NOT EXISTS arp_updated_at TIMESTAMPTZ;


ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS vendor TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS display_serial TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS mac TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS hardware_version TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS last_online TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS last_offline_reason TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS status_code INTEGER;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS software_version TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS tx_power_dbm REAL;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS bias_current_ma REAL;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS voltage_v REAL;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS temperature_c REAL;

ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS pon_id INTEGER;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS onu_number INTEGER;

CREATE INDEX IF NOT EXISTS idx_olt_onu_metrics_pon
    ON olt_onu_metrics (olt_id, pon_id, onu_number);


CREATE TABLE IF NOT EXISTS pppoe_sessions (
    id BIGSERIAL PRIMARY KEY,
    router_id TEXT NOT NULL,
    username TEXT,
    mac TEXT,
    ip_address TEXT,
    uptime TEXT,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pppoe_sessions_router_recorded
    ON pppoe_sessions (router_id, recorded_at);

CREATE INDEX IF NOT EXISTS idx_pppoe_sessions_mac
    ON pppoe_sessions (mac);

CREATE INDEX IF NOT EXISTS idx_pppoe_sessions_username
    ON pppoe_sessions (router_id, username, recorded_at);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'pppoe_sessions_router_username_key'
    ) THEN
        DELETE FROM pppoe_sessions
        WHERE username IS NOT NULL
          AND id NOT IN (
              SELECT DISTINCT ON (router_id, username) id
              FROM pppoe_sessions
              WHERE username IS NOT NULL
              ORDER BY router_id, username, recorded_at DESC, id DESC
          );

        ALTER TABLE pppoe_sessions
            ADD CONSTRAINT pppoe_sessions_router_username_key UNIQUE (router_id, username);
    END IF;
END $$;


CREATE TABLE IF NOT EXISTS arp_entries (
    id BIGSERIAL PRIMARY KEY,
    router_id TEXT NOT NULL,
    ip_address TEXT,
    mac TEXT,
    interface_name TEXT,
    is_dynamic BOOLEAN,
    is_complete BOOLEAN,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_arp_entries_router_recorded
    ON arp_entries (router_id, recorded_at);

CREATE INDEX IF NOT EXISTS idx_arp_entries_mac
    ON arp_entries (mac);

CREATE INDEX IF NOT EXISTS idx_arp_entries_static
    ON arp_entries (router_id, mac) WHERE is_dynamic = FALSE;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'arp_entries_router_ip_key'
    ) THEN
        DELETE FROM arp_entries
        WHERE ip_address IS NOT NULL
          AND id NOT IN (
              SELECT DISTINCT ON (router_id, ip_address) id
              FROM arp_entries
              WHERE ip_address IS NOT NULL
              ORDER BY router_id, ip_address, recorded_at DESC, id DESC
          );

        ALTER TABLE arp_entries
            ADD CONSTRAINT arp_entries_router_ip_key UNIQUE (router_id, ip_address);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_olt_onu_metrics_mac
    ON olt_onu_metrics (mac);


CREATE TABLE IF NOT EXISTS olt_onu_macs (
    id BIGSERIAL PRIMARY KEY,
    olt_id TEXT NOT NULL,
    onu_index TEXT NOT NULL,
    mac TEXT NOT NULL,
    vlan INTEGER NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (olt_id, onu_index, mac, vlan)
);

CREATE INDEX IF NOT EXISTS idx_olt_onu_macs_lookup
    ON olt_onu_macs (olt_id, onu_index);

CREATE INDEX IF NOT EXISTS idx_olt_onu_macs_mac
    ON olt_onu_macs (mac);


-- ZTE extra ONU fields (description, IP, last offline time)
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS ip_address TEXT;
ALTER TABLE olt_onu_metrics ADD COLUMN IF NOT EXISTS last_offline TEXT;

-- History of OLT configuration changes made through the NMS (never stores passwords)
CREATE TABLE IF NOT EXISTS olt_config_jobs (
    id BIGSERIAL PRIMARY KEY,
    olt_id TEXT NOT NULL,
    olt_name TEXT,
    onu_index TEXT,
    kind TEXT NOT NULL,
    requested_by TEXT,
    status TEXT NOT NULL,
    commands JSONB,
    failed_step INTEGER,
    error TEXT,
    saved BOOLEAN,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_olt_config_jobs_olt_started
    ON olt_config_jobs (olt_id, started_at DESC);

-- PPPoE usernames read from OLT configs over SSH (used to match ONUs to router sessions)
CREATE TABLE IF NOT EXISTS olt_onu_pppoe (
    olt_id TEXT NOT NULL,
    onu_index TEXT NOT NULL,
    username TEXT,
    vlan_profile TEXT,
    read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (olt_id, onu_index)
);


CREATE TABLE IF NOT EXISTS olt_unsaved_changes (
    id SERIAL PRIMARY KEY,
    olt_id VARCHAR(255) NOT NULL,
    target_type VARCHAR(50) NOT NULL, 
    target_id VARCHAR(255) NOT NULL,  
    operation VARCHAR(50) NOT NULL,   
    payload JSONB,                    
    created_at TIMESTAMP DEFAULT now()
);

-- Index to quickly look up dirty state per OLT
CREATE INDEX IF NOT EXISTS idx_olt_unsaved_olt_id 
    ON olt_unsaved_changes(olt_id);
-- ============================================================
-- VLAN database module (spec section 8). ZTE C300's SSH CLI has no
-- "describe this VLAN" concept of its own -- a VLAN is just a numeric id
-- referenced by service-port/gemport lines (see zteConfig.js) -- so there is
-- nothing to audit-and-preserve here; this is new, local metadata the OLT
-- itself does not store: a friendly name, a purpose tag and a description per
-- VLAN id, per OLT. It is intentionally NOT a duplicate attempt at "creating"
-- a VLAN on the OLT via unverified CLI -- actual VLAN provisioning already
-- happens through the existing, hardware-confirmed registration/edit plans in
-- zteConfig.js. This table only makes the numeric ids human-readable and
-- lets an admin see at a glance what a given VLAN id is used for.
CREATE TABLE IF NOT EXISTS vlans (
    id SERIAL PRIMARY KEY,
    olt_id TEXT NOT NULL,
    vlan_id INTEGER NOT NULL CHECK (vlan_id BETWEEN 1 AND 4094),
    name TEXT,
    vlan_type TEXT,            -- 'internet' | 'iptv' | 'management' | 'voip' | 'other'
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (olt_id, vlan_id)
);

CREATE INDEX IF NOT EXISTS idx_vlans_olt_id
    ON vlans (olt_id);

-- The VLAN an ONU is actually using, as last read live from the OLT (via
-- getOnuConfig's parse of its service-port line). Opportunistically kept
-- current whenever that ONU's config is read or changed -- the same
-- read-caches-to-DB pattern olt_onu_pppoe already uses -- so the VLAN
-- Database page can show real membership counts from the database instead of
-- fanning out hundreds of live SSH reads every time it's opened.
ALTER TABLE onus ADD COLUMN IF NOT EXISTS vlan_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_onus_vlan_id
    ON onus (olt_id, vlan_id);

-- ============================================================
-- PON labels (2026-12-23): human-readable metadata per PON port, shown on the
-- PON Monitoring page. Local NMS data only: nothing here is read from or
-- written to the OLT, and no existing table is touched.
--
-- One row per port, identified by OLT id + frame (rack/shelf) + slot + PON id.
-- olt_id is the oltlist.json id (as in vlans/ftth_*): no FK is possible.
--
-- Same as src/db/migrations/2026-12-pon-labels.sql; running it again changes nothing.
CREATE TABLE IF NOT EXISTS olt_pon_labels (
    id          BIGSERIAL PRIMARY KEY,
    olt_id      TEXT        NOT NULL,
    frame       INTEGER     NOT NULL DEFAULT 1,
    slot        INTEGER     NOT NULL,
    pon_id      INTEGER     NOT NULL,
    line_name   TEXT,
    location    TEXT,
    note        TEXT,
    updated_by  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT olt_pon_labels_port_key  UNIQUE (olt_id, frame, slot, pon_id),
    CONSTRAINT olt_pon_labels_olt_chk   CHECK (length(olt_id) BETWEEN 1 AND 128),
    CONSTRAINT olt_pon_labels_frame_chk CHECK (frame BETWEEN 0 AND 15),
    CONSTRAINT olt_pon_labels_slot_chk  CHECK (slot BETWEEN 0 AND 63),
    CONSTRAINT olt_pon_labels_pon_chk   CHECK (pon_id BETWEEN 1 AND 128),
    CONSTRAINT olt_pon_labels_len_chk   CHECK (coalesce(length(line_name), 0) <= 64
                                           AND coalesce(length(location), 0)  <= 128
                                           AND coalesce(length(note), 0)      <= 256),
    CONSTRAINT olt_pon_labels_some_chk  CHECK (coalesce(line_name, location, note) IS NOT NULL)
);

COMMENT ON TABLE olt_pon_labels IS 'PON port labels (NMS metadata only, never sent to the OLT). Added 2026-12-23.';

-- ============================================================
-- FTTH Map (2026-12-27): OTB, ODC, customers and the ODP -> ODC link. Same as
-- src/db/migrations/2026-12-ftth-2b.sql (rules and reasons are explained
-- there); running it again changes nothing.
BEGIN;

-- ---------------------------------------------------------------- OTB
CREATE TABLE IF NOT EXISTS ftth_otbs (
    id            SERIAL PRIMARY KEY,
    olt_id        TEXT NOT NULL,                       -- scope + access control (oltlist.json id; no FK possible)
    code          TEXT NOT NULL CHECK (btrim(code) <> '' AND length(code) <= 64),
    name          TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 128),
    otb_type      TEXT CHECK (otb_type IS NULL OR otb_type IN ('rack_mount', 'wall_mount', 'pole_mount', 'outdoor_cabinet', 'joint_closure', 'other')),
    address       TEXT CHECK (address IS NULL OR length(address) <= 500),
    latitude      DOUBLE PRECISION,
    longitude     DOUBLE PRECISION,
    core_capacity INTEGER CHECK (core_capacity IS NULL OR core_capacity BETWEEN 1 AND 1000),
    cores_used    INTEGER CHECK (cores_used IS NULL OR cores_used >= 0),   -- NULL = not known
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('planned', 'active', 'maintenance', 'decommissioned')),
    description   TEXT CHECK (description IS NULL OR length(description) <= 1000),
    notes         TEXT CHECK (notes IS NULL OR length(notes) <= 4000),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ftth_otbs_cores_le_capacity CHECK (cores_used IS NULL OR core_capacity IS NULL OR cores_used <= core_capacity),
    CONSTRAINT ftth_otbs_coord_pair  CHECK ((latitude IS NULL) = (longitude IS NULL)),
    CONSTRAINT ftth_otbs_coord_valid CHECK (latitude IS NULL OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND NOT (latitude = 0 AND longitude = 0))),
    CONSTRAINT ftth_otbs_olt_code_key UNIQUE (olt_id, code),
    CONSTRAINT ftth_otbs_id_olt_key   UNIQUE (id, olt_id)          -- target of the same-OLT composite FK below
);
CREATE INDEX IF NOT EXISTS idx_ftth_otbs_olt    ON ftth_otbs (olt_id);
CREATE INDEX IF NOT EXISTS idx_ftth_otbs_coords ON ftth_otbs (latitude, longitude) WHERE latitude IS NOT NULL;

-- ---------------------------------------------------------------- ODC
CREATE TABLE IF NOT EXISTS ftth_odcs (
    id              SERIAL PRIMARY KEY,
    olt_id          TEXT NOT NULL,
    otb_id          INTEGER,                           -- optional parent; NULL = not linked / not known
    code            TEXT NOT NULL CHECK (btrim(code) <> '' AND length(code) <= 64),
    name            TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 128),
    address         TEXT CHECK (address IS NULL OR length(address) <= 500),
    latitude        DOUBLE PRECISION,
    longitude       DOUBLE PRECISION,
    capacity_ports  INTEGER CHECK (capacity_ports IS NULL OR capacity_ports BETWEEN 1 AND 1024),  -- output ports toward ODPs
    splitter_config TEXT CHECK (splitter_config IS NULL OR length(splitter_config) <= 64),       -- e.g. '4 x 1:8', as written by the operator
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('planned', 'active', 'maintenance', 'decommissioned')),
    description     TEXT CHECK (description IS NULL OR length(description) <= 1000),
    notes           TEXT CHECK (notes IS NULL OR length(notes) <= 4000),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ftth_odcs_coord_pair  CHECK ((latitude IS NULL) = (longitude IS NULL)),
    CONSTRAINT ftth_odcs_coord_valid CHECK (latitude IS NULL OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND NOT (latitude = 0 AND longitude = 0))),
    CONSTRAINT ftth_odcs_olt_code_key UNIQUE (olt_id, code),
    -- The OTB must belong to the same OLT (checked by the database, not only the API).
    CONSTRAINT ftth_odcs_otb_fkey FOREIGN KEY (otb_id, olt_id) REFERENCES ftth_otbs (id, olt_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_ftth_odcs_olt    ON ftth_odcs (olt_id);
CREATE INDEX IF NOT EXISTS idx_ftth_odcs_otb    ON ftth_odcs (otb_id) WHERE otb_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ftth_odcs_coords ON ftth_odcs (latitude, longitude) WHERE latitude IS NOT NULL;

-- ---------------------------------------------------------------- ODP -> ODC (existing table, one nullable column)
ALTER TABLE odps ADD COLUMN IF NOT EXISTS odc_id INTEGER REFERENCES ftth_odcs (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_odps_odc_id ON odps (odc_id) WHERE odc_id IS NOT NULL;
-- Or behind another ODP, on one of its splitter ports (2027-01-02). feed_port:
-- the output port of that ODC, or the splitter port of that ODP.
ALTER TABLE odps ADD COLUMN IF NOT EXISTS parent_odp_id INTEGER REFERENCES odps (id);
ALTER TABLE odps ADD COLUMN IF NOT EXISTS feed_port INTEGER CHECK (feed_port IS NULL OR feed_port BETWEEN 1 AND 1024);
CREATE UNIQUE INDEX IF NOT EXISTS uq_odps_odc_port ON odps (odc_id, feed_port) WHERE odc_id IS NOT NULL AND feed_port IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_odps_parent_port ON odps (parent_odp_id, feed_port) WHERE parent_odp_id IS NOT NULL AND feed_port IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_odps_parent ON odps (parent_odp_id) WHERE parent_odp_id IS NOT NULL;

-- An ODC can feed ODPs of several OLTs, and an ODP can have clients of several
-- OLTs: which OLT a box belongs to follows from the clients (see the end of
-- this file). Databases made before 2026-12-30 still have the old rule.
DROP TRIGGER IF EXISTS trg_odps_odc_same_olt ON odps;
DROP TRIGGER IF EXISTS trg_ftth_odcs_olt_locked ON ftth_odcs;
DROP FUNCTION IF EXISTS ftth_check_odp_odc_olt();
DROP FUNCTION IF EXISTS ftth_check_odc_olt_change();

-- ---------------------------------------------------------------- customers
CREATE TABLE IF NOT EXISTS ftth_customers (
    id                  SERIAL PRIMARY KEY,
    olt_id              TEXT NOT NULL,
    customer_code       TEXT NOT NULL CHECK (btrim(customer_code) <> '' AND length(customer_code) <= 64),
    name                TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 128),
    phone               TEXT CHECK (phone IS NULL OR phone ~ '^\+?[0-9][0-9 ()-]{4,30}$'),
    address             TEXT CHECK (address IS NULL OR length(address) <= 500),
    latitude            DOUBLE PRECISION,
    longitude           DOUBLE PRECISION,
    service_package     TEXT CHECK (service_package IS NULL OR length(service_package) <= 64),
    -- Chosen by an operator (possibly from the "nearest ODP" list); never set automatically.
    odp_id              INTEGER REFERENCES odps (id) ON DELETE RESTRICT,
    odp_port            INTEGER CHECK (odp_port IS NULL OR odp_port BETWEEN 1 AND 64),
    -- Optional ONU binding. Customers can exist before an ONU is installed.
    onu_index           TEXT,
    -- Serial and time of the last binding. Kept when the binding is cleared
    -- (e.g. the ONU registry row is removed), so a replaced ONU can be spotted.
    onu_serial_snapshot TEXT CHECK (onu_serial_snapshot IS NULL OR length(onu_serial_snapshot) <= 64),
    onu_bound_at        TIMESTAMPTZ,
    installation_status TEXT NOT NULL DEFAULT 'survey'
        CHECK (installation_status IN ('survey', 'waiting_installation', 'ready_to_install', 'installed', 'active', 'inactive')),
    service_status      TEXT NOT NULL DEFAULT 'not_started'
        CHECK (service_status IN ('not_started', 'active', 'suspended', 'terminated')),
    installed_on        DATE,
    technician_notes    TEXT CHECK (technician_notes IS NULL OR length(technician_notes) <= 4000),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ftth_customers_code_key     UNIQUE (customer_code),
    CONSTRAINT ftth_customers_coord_pair   CHECK ((latitude IS NULL) = (longitude IS NULL)),
    CONSTRAINT ftth_customers_coord_valid  CHECK (latitude IS NULL OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND NOT (latitude = 0 AND longitude = 0))),
    CONSTRAINT ftth_customers_port_needs_odp CHECK (odp_port IS NULL OR odp_id IS NOT NULL),
    -- ONU must exist in the ONU registry of the SAME OLT (olt_id is part of the key).
    -- If that registry row is removed, only the binding is cleared; the customer stays.
    CONSTRAINT ftth_customers_onu_fkey FOREIGN KEY (olt_id, onu_index)
        REFERENCES onus (olt_id, onu_index) ON DELETE SET NULL (onu_index) ON UPDATE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_ftth_customers_olt    ON ftth_customers (olt_id);
CREATE INDEX IF NOT EXISTS idx_ftth_customers_odp    ON ftth_customers (odp_id) WHERE odp_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ftth_customers_coords ON ftth_customers (latitude, longitude) WHERE latitude IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ftth_customers_name   ON ftth_customers (lower(name));
-- One customer per ODP port, one customer per ONU.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ftth_customers_odp_port ON ftth_customers (odp_id, odp_port) WHERE odp_port IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ftth_customers_onu      ON ftth_customers (olt_id, onu_index) WHERE onu_index IS NOT NULL;


-- ============================================================================
-- Revision 1 (review of 2026-12-12): consistency and capacity, enforced by the
-- database so no API, script or race can get around them.
--
--  * ODP slot usage has ONE definition, ftth_odp_used():
--      every customer linked to the ODP (with or without a port number)
--    + every ONU linked to the ODP that is NOT bound to a customer of that ODP.
--    An ONU bound to a customer of the same ODP is therefore counted once.
--  * A change that ADDS usage to an ODP is refused when usage would exceed its
--    splitter size. Changes that do not add usage are never refused, so an ODP
--    that is already over capacity (legacy data) can still be cleaned up.
--  * Before counting, the ODP row is locked (FOR NO KEY UPDATE), so two
--    operators taking the last slot or the same port at the same time are
--    serialised: the second one is refused. Port uniqueness is additionally
--    guaranteed by uq_ftth_customers_odp_port.
--  * A customer and its bound ONU always have the same ODP: whichever of the
--    two is changed or cleared last, the other follows (2026-12-31). An ONU
--    that is taken away from its customer leaves the ODP.
--  * These checks need READ COMMITTED (PostgreSQL's and the NMS's default);
--    under REPEATABLE READ / SERIALIZABLE they refuse instead of guessing.
-- ============================================================================

-- Slots in use on one ODP (single source of truth; also for the API/UI later).
CREATE OR REPLACE FUNCTION ftth_odp_used(p_odp_id INTEGER) RETURNS INTEGER LANGUAGE sql STABLE AS $$
    SELECT ((SELECT count(*) FROM ftth_customers c WHERE c.odp_id = p_odp_id)
          + (SELECT count(*) FROM onus u
              WHERE u.odp_id = p_odp_id
                AND NOT EXISTS (SELECT 1 FROM ftth_customers c
                                 WHERE c.olt_id = u.olt_id AND c.onu_index = u.onu_index AND c.odp_id = p_odp_id))
          + (SELECT count(*) FROM odps k WHERE k.parent_odp_id = p_odp_id))::int        -- ODPs behind it
$$;

CREATE OR REPLACE FUNCTION ftth_require_read_committed() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'FTTH capacity checks need READ COMMITTED isolation (got %)', current_setting('transaction_isolation')
            USING ERRCODE = '0A000', CONSTRAINT = 'ftth_requires_read_committed';
    END IF;
END $$;

-- Lock the ODP row, then refuse if usage exceeds the splitter size (if known).
CREATE OR REPLACE FUNCTION ftth_assert_odp_capacity(p_odp_id INTEGER) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    size INTEGER;
    used INTEGER;
BEGIN
    PERFORM ftth_require_read_committed();
    SELECT splitter_ports INTO size FROM odps WHERE id = p_odp_id FOR NO KEY UPDATE;
    IF size IS NULL THEN
        RETURN;                                   -- capacity unknown: nothing to enforce
    END IF;
    used := ftth_odp_used(p_odp_id);             -- fresh snapshot, taken after the lock
    IF used > size THEN
        RAISE EXCEPTION 'ODP % is full: % of % ports would be in use', p_odp_id, used, size
            USING ERRCODE = '23514', CONSTRAINT = 'ftth_odp_capacity';
    END IF;
END $$;

BEGIN;
-- Pairs from before that rule, where only one side had the ODP. The customer's
-- is taken when it has one. Without the triggers, so that a full ODP is no error.
DROP TRIGGER IF EXISTS trg_ftth_customers_odp ON ftth_customers;
DROP TRIGGER IF EXISTS trg_ftth_customers_capacity ON ftth_customers;
DROP TRIGGER IF EXISTS trg_onus_ftth_odp_conflict ON onus;
DROP TRIGGER IF EXISTS trg_onus_ftth_a_customer ON onus;
DROP TRIGGER IF EXISTS trg_onus_ftth_capacity_upd ON onus;
DROP FUNCTION IF EXISTS ftth_check_onu_odp_conflict();
UPDATE onus u SET odp_id = c.odp_id FROM ftth_customers c
 WHERE c.olt_id = u.olt_id AND c.onu_index = u.onu_index AND c.odp_id IS NOT NULL AND u.odp_id IS DISTINCT FROM c.odp_id;
UPDATE ftth_customers c SET odp_id = u.odp_id FROM onus u
 WHERE c.olt_id = u.olt_id AND c.onu_index = u.onu_index AND c.odp_id IS NULL AND u.odp_id IS NOT NULL;

-- ---------------------------------------------------------------- customers: BEFORE (a new ONU brings its ODP)
CREATE OR REPLACE FUNCTION ftth_check_customer_odp() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    onu_odp INTEGER;
BEGIN
    IF NEW.onu_index IS NOT NULL THEN
        -- The lock: a concurrent change of this ONU's ODP waits for us (and vice versa).
        SELECT odp_id INTO onu_odp FROM onus WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index FOR NO KEY UPDATE;
        IF NEW.odp_id IS NULL AND (TG_OP = 'INSERT' OR NEW.onu_index IS DISTINCT FROM OLD.onu_index) THEN
            NEW.odp_id := onu_odp;
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_customers_odp
    BEFORE INSERT OR UPDATE OF odp_id, odp_port, olt_id, onu_index ON ftth_customers
    FOR EACH ROW EXECUTE FUNCTION ftth_check_customer_odp();

-- ---------------------------------------------------------------- customers: AFTER (the ONU follows; port range + capacity, under lock)
CREATE OR REPLACE FUNCTION ftth_check_customer_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    onu_changed BOOLEAN;
    onu_was     INTEGER;      -- ODP of the ONU before this change
    size        INTEGER;
    used        INTEGER;
BEGIN
    IF TG_OP = 'UPDATE'
       AND NEW.odp_id   IS NOT DISTINCT FROM OLD.odp_id
       AND NEW.odp_port IS NOT DISTINCT FROM OLD.odp_port
       AND (NEW.olt_id, NEW.onu_index) IS NOT DISTINCT FROM (OLD.olt_id, OLD.onu_index) THEN
        RETURN NULL;
    END IF;
    onu_changed := TG_OP = 'INSERT' OR (NEW.olt_id, NEW.onu_index) IS DISTINCT FROM (OLD.olt_id, OLD.onu_index);

    IF NEW.onu_index IS NOT NULL THEN
        SELECT odp_id INTO onu_was FROM onus WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index;
        IF onu_was IS DISTINCT FROM NEW.odp_id THEN
            UPDATE onus SET odp_id = NEW.odp_id, updated_at = now() WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index;
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND onu_changed AND OLD.onu_index IS NOT NULL THEN
        UPDATE onus SET odp_id = NULL, updated_at = now()
         WHERE olt_id = OLD.olt_id AND onu_index = OLD.onu_index AND odp_id IS NOT NULL;
    END IF;
    IF NEW.odp_id IS NULL THEN
        RETURN NULL;
    END IF;

    PERFORM ftth_require_read_committed();
    SELECT splitter_ports INTO size FROM odps WHERE id = NEW.odp_id FOR NO KEY UPDATE;
    IF NEW.odp_port IS NOT NULL AND EXISTS (SELECT 1 FROM odps WHERE parent_odp_id = NEW.odp_id AND feed_port = NEW.odp_port) THEN
        RAISE EXCEPTION 'Port % of ODP % feeds another ODP', NEW.odp_port, NEW.odp_id
            USING ERRCODE = '23514', CONSTRAINT = 'ftth_port_feeds_odp';
    END IF;
    IF size IS NULL THEN
        RETURN NULL;
    END IF;
    IF NEW.odp_port IS NOT NULL AND NEW.odp_port > size THEN
        RAISE EXCEPTION 'Port % does not exist on ODP % (1:%)', NEW.odp_port, NEW.odp_id, size
            USING ERRCODE = '23514', CONSTRAINT = 'ftth_customers_port_in_range';
    END IF;
    -- No new slot is taken when the customer, or its new ONU, was on this ODP already.
    IF TG_OP = 'UPDATE' THEN
        IF OLD.odp_id = NEW.odp_id THEN
            RETURN NULL;
        END IF;
    END IF;
    IF onu_changed AND onu_was = NEW.odp_id THEN
        RETURN NULL;
    END IF;
    used := ftth_odp_used(NEW.odp_id);
    IF used > size THEN
        RAISE EXCEPTION 'ODP % is full: % of % ports would be in use', NEW.odp_id, used, size
            USING ERRCODE = '23514', CONSTRAINT = 'ftth_odp_capacity';
    END IF;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_customers_capacity
    AFTER INSERT OR UPDATE OF odp_id, odp_port, olt_id, onu_index ON ftth_customers
    FOR EACH ROW EXECUTE FUNCTION ftth_check_customer_capacity();

-- ---------------------------------------------------------------- onus (existing table): the customer follows; capacity
-- Fires only when onus.odp_id really changes (Topology "assign ONU to ODP", or
-- clearing it). The port number belongs to the old ODP, so it is cleared.
-- "a_": runs before the capacity check, which then finds the customer in place.
CREATE OR REPLACE FUNCTION ftth_onu_odp_to_customer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- The ODP itself is being deleted: that is refused while customers are on it.
    IF NEW.odp_id IS NULL AND NOT EXISTS (SELECT 1 FROM odps WHERE id = OLD.odp_id) THEN
        RETURN NULL;
    END IF;
    UPDATE ftth_customers SET odp_id = NEW.odp_id, odp_port = NULL, updated_at = now()
     WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index AND odp_id IS DISTINCT FROM NEW.odp_id;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_onus_ftth_a_customer
    AFTER UPDATE OF odp_id ON onus
    FOR EACH ROW WHEN (NEW.odp_id IS DISTINCT FROM OLD.odp_id)
    EXECUTE FUNCTION ftth_onu_odp_to_customer();

CREATE OR REPLACE FUNCTION ftth_check_onu_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- Bound to a customer already on this ODP: the slot is already counted.
    IF EXISTS (SELECT 1 FROM ftth_customers
                WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index AND odp_id = NEW.odp_id) THEN
        RETURN NULL;
    END IF;
    PERFORM ftth_assert_odp_capacity(NEW.odp_id);
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_onus_ftth_capacity_ins
    AFTER INSERT ON onus
    FOR EACH ROW WHEN (NEW.odp_id IS NOT NULL)
    EXECUTE FUNCTION ftth_check_onu_capacity();
CREATE OR REPLACE TRIGGER trg_onus_ftth_capacity_upd
    AFTER UPDATE OF odp_id ON onus
    FOR EACH ROW WHEN (NEW.odp_id IS NOT NULL AND NEW.odp_id IS DISTINCT FROM OLD.odp_id)
    EXECUTE FUNCTION ftth_check_onu_capacity();
COMMIT;

-- ---------------------------------------------------------------- odps (existing table): splitter changes
-- Shrinking the splitter (or setting it for the first time) may not leave more
-- slots in use than ports, nor a customer on a port that no longer exists.
-- Growing the splitter, keeping it, or setting it to NULL (unknown) is free.
CREATE OR REPLACE FUNCTION ftth_check_odp_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    used     INTEGER;
    max_port INTEGER;
BEGIN
    IF NEW.splitter_ports IS NOT NULL AND (OLD.splitter_ports IS NULL OR NEW.splitter_ports < OLD.splitter_ports) THEN
        PERFORM ftth_require_read_committed();
        used := ftth_odp_used(NEW.id);           -- the row is locked by this UPDATE already
        IF used > NEW.splitter_ports THEN
            RAISE EXCEPTION 'ODP % has % ports in use; splitter cannot be set to %', NEW.id, used, NEW.splitter_ports
                USING ERRCODE = '23514', CONSTRAINT = 'odps_splitter_below_used';
        END IF;
        SELECT max(odp_port) INTO max_port FROM ftth_customers WHERE odp_id = NEW.id;
        IF max_port > NEW.splitter_ports THEN
            RAISE EXCEPTION 'ODP % has a customer on port %; splitter cannot be set to %', NEW.id, max_port, NEW.splitter_ports
                USING ERRCODE = '23514', CONSTRAINT = 'odps_splitter_port_out_of_range';
        END IF;
        IF EXISTS (SELECT 1 FROM odps WHERE parent_odp_id = NEW.id AND feed_port > NEW.splitter_ports) THEN
            RAISE EXCEPTION 'ODP % feeds another ODP from a port above %', NEW.id, NEW.splitter_ports
                USING ERRCODE = '23514', CONSTRAINT = 'ftth_feed_port_in_range';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_odps_ftth_change
    BEFORE UPDATE OF splitter_ports ON odps
    FOR EACH ROW EXECUTE FUNCTION ftth_check_odp_change();

-- ---------------------------------------------------------------- OLT deletion guard (E2)
-- OLTs live in oltlist.json, so the database cannot refuse an OLT deletion by
-- itself. The application must call this BEFORE removing the OLT and refuse
-- (409) when it returns any row. Nothing is ever orphaned or deleted for it.
CREATE OR REPLACE FUNCTION ftth_olt_dependents(p_olt_id TEXT)
    RETURNS TABLE (kind TEXT, id INTEGER, code TEXT, name TEXT) LANGUAGE sql STABLE AS $$
    SELECT 'otb', t.id, t.code, t.name FROM ftth_otbs t WHERE t.olt_id = p_olt_id
    UNION ALL
    SELECT 'odc', d.id, d.code, d.name FROM ftth_odcs d WHERE d.olt_id = p_olt_id
    UNION ALL
    SELECT 'customer', c.id, c.customer_code, c.name FROM ftth_customers c
     WHERE c.olt_id = p_olt_id
        OR c.odp_id IN (SELECT o.id FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE a.olt_id = p_olt_id)
    ORDER BY 1, 3
$$;

COMMIT;

-- Sign-ins of the Android app (services/authService.js). Only a hash of the
-- token is stored. Not included in backups.
CREATE TABLE IF NOT EXISTS app_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_app_sessions_user ON app_sessions (user_id);


-- Service plans (billing). The price belongs to the plan, per month; every ONU
-- can have one plan. The currency is a setting (BILLING_CURRENCY).
CREATE TABLE IF NOT EXISTS service_plans (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 64),
    description TEXT CHECK (description IS NULL OR length(description) <= 500),
    download_mbps NUMERIC(10, 2) CHECK (download_mbps IS NULL OR download_mbps > 0),
    upload_mbps NUMERIC(10, 2) CHECK (upload_mbps IS NULL OR upload_mbps > 0),
    price NUMERIC(14, 2) NOT NULL CHECK (price >= 0),
    active BOOLEAN NOT NULL DEFAULT TRUE,       -- FALSE: kept by its ONUs, not offered any more
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_plans_name ON service_plans (lower(name));

ALTER TABLE onus ADD COLUMN IF NOT EXISTS service_plan_id INTEGER REFERENCES service_plans (id) ON DELETE RESTRICT;
ALTER TABLE onus ADD COLUMN IF NOT EXISTS service_plan_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_onus_service_plan ON onus (service_plan_id) WHERE service_plan_id IS NOT NULL;


-- Jobs for technicians (beta).
CREATE TABLE IF NOT EXISTS jobs (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 120),
    description TEXT CHECK (description IS NULL OR length(description) <= 2000),
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'urgent')),
    status TEXT NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned', 'in_progress', 'done', 'cancelled')),
    due_on DATE,
    -- olt_id is the oltlist.json id: no FK is possible.
    olt_id TEXT,
    onu_index TEXT CHECK (onu_index IS NULL OR olt_id IS NOT NULL),
    onu_name TEXT,
    assigned_to INTEGER REFERENCES users (id) ON DELETE SET NULL,
    assigned_name TEXT NOT NULL,                -- kept when the account is deleted
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_name TEXT NOT NULL,
    result_note TEXT CHECK (result_note IS NULL OR length(result_note) <= 2000),
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_jobs_assigned ON jobs (assigned_to, status);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs (created_at DESC);


-- ============================================================================
-- Clients, billing and jobs (2026-12-29).

-- "admin" manages clients and billing now; the separate billing role is gone.
UPDATE users SET role = 'admin' WHERE role = 'billing';

-- The plan, the due date and the contact data belong to the client.
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS service_plan_id INTEGER REFERENCES service_plans (id) ON DELETE RESTRICT;
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS due_on DATE;
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS last_paid_on DATE;
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS phone2 TEXT CHECK (phone2 IS NULL OR phone2 ~ '^\+?[0-9][0-9 ()-]{4,30}$');
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS email TEXT CHECK (email IS NULL OR length(email) <= 254);
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS billing_notes TEXT CHECK (billing_notes IS NULL OR length(billing_notes) <= 2000);
CREATE INDEX IF NOT EXISTS idx_ftth_customers_plan ON ftth_customers (service_plan_id) WHERE service_plan_id IS NOT NULL;

-- Plans given to ONUs before clients had them move to the client of the ONU.
UPDATE ftth_customers c SET service_plan_id = o.service_plan_id
  FROM onus o
 WHERE o.olt_id = c.olt_id AND o.onu_index = c.onu_index AND o.service_plan_id IS NOT NULL AND c.service_plan_id IS NULL;
UPDATE onus o SET service_plan_id = NULL, service_plan_at = NULL
 WHERE service_plan_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM ftth_customers c WHERE c.olt_id = o.olt_id AND c.onu_index = o.onu_index);

-- A job is about a client, can have a team, and can be asked for or delayed.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES ftth_customers (id) ON DELETE SET NULL;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_name TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS delay_to DATE;            -- set: an answer to a delay request is open
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS delay_reason TEXT CHECK (delay_reason IS NULL OR length(delay_reason) <= 500);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS delay_by INTEGER REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS delay_name TEXT;
ALTER TABLE jobs ALTER COLUMN assigned_name DROP NOT NULL;
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check CHECK (status IN ('requested', 'assigned', 'in_progress', 'done', 'cancelled', 'rejected'));
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_result_note_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_result_note_check CHECK (result_note IS NULL OR length(result_note) <= 4000);
CREATE INDEX IF NOT EXISTS idx_jobs_customer ON jobs (customer_id) WHERE customer_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS job_members (
    job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    username TEXT NOT NULL,                     -- kept when the account is deleted
    user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (job_id, username)
);
CREATE INDEX IF NOT EXISTS idx_job_members_user ON job_members (user_id);

-- Photos of the work. In the database, so that a backup holds them too; the
-- app and the web page make them small before they send them.
CREATE TABLE IF NOT EXISTS job_files (
    id SERIAL PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    mime TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
    size INTEGER NOT NULL,
    data BYTEA NOT NULL,
    uploaded_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    uploaded_name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_job_files_job ON job_files (job_id);

-- What was told to whom about a job. A phone without a connection asks for
-- what it missed (GET /api/jobs/notices). Kept for 30 days.
CREATE TABLE IF NOT EXISTS job_notices (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    event TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_job_notices_user ON job_notices (user_id, id);

-- Jobs from before: one technician, and an ONU instead of a client.
INSERT INTO job_members (job_id, username, user_id, assigned_at)
SELECT id, assigned_name, assigned_to, assigned_at FROM jobs WHERE assigned_name IS NOT NULL
ON CONFLICT DO NOTHING;
UPDATE jobs SET assigned_name = NULL, assigned_to = NULL WHERE assigned_name IS NOT NULL;
UPDATE jobs j SET customer_id = c.id, customer_name = c.name, olt_id = NULL, onu_index = NULL
  FROM ftth_customers c
 WHERE j.customer_id IS NULL AND j.onu_index IS NOT NULL AND c.olt_id = j.olt_id AND c.onu_index = j.onu_index;


-- ============================================================
-- Boxes without an OLT, and the other things along the cables (2026-12-30).
--
-- An area, OTB or ODC may have no OLT (olt_id NULL): it was imported from a map
-- file, or added without choosing one. Which OLTs a box serves is worked out:
--   ODP  the OLT of its area (if any) + the OLTs of its clients and ONUs
--   ODC  its own OLT (if any) + those of its ODPs
--   OTB  its own OLT (if any) + those of its ODCs
-- So a box can belong to no OLT yet, to one, or to several.
-- ============================================================
BEGIN;

ALTER TABLE olt_areas ALTER COLUMN olt_id DROP NOT NULL;
ALTER TABLE olt_areas ADD COLUMN IF NOT EXISTS code TEXT;          -- short name, e.g. GLK
CREATE UNIQUE INDEX IF NOT EXISTS uq_olt_areas_free_name ON olt_areas (lower(name)) WHERE olt_id IS NULL;

ALTER TABLE ftth_otbs ALTER COLUMN olt_id DROP NOT NULL;
ALTER TABLE ftth_otbs ADD COLUMN IF NOT EXISTS area_id INTEGER REFERENCES olt_areas (id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ftth_otbs_free_code ON ftth_otbs (lower(code)) WHERE olt_id IS NULL;
ALTER TABLE ftth_odcs ALTER COLUMN olt_id DROP NOT NULL;
ALTER TABLE ftth_odcs ADD COLUMN IF NOT EXISTS area_id INTEGER REFERENCES olt_areas (id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ftth_odcs_free_code ON ftth_odcs (lower(code)) WHERE olt_id IS NULL;

-- An ODPD is the box between the server and the ODCs: the same place in the
-- network as an OTB, so it is one, with its own type.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ftth_otbs_otb_type_check' AND pg_get_constraintdef(oid) LIKE '%odpd%') THEN
        ALTER TABLE ftth_otbs DROP CONSTRAINT IF EXISTS ftth_otbs_otb_type_check;
        ALTER TABLE ftth_otbs ADD CONSTRAINT ftth_otbs_otb_type_check
            CHECK (otb_type IS NULL OR otb_type IN ('odpd', 'rack_mount', 'wall_mount', 'pole_mount', 'outdoor_cabinet', 'joint_closure', 'other'));
    END IF;
    -- The link ODC -> OTB no longer includes the OLT.
    IF (SELECT array_length(conkey, 1) FROM pg_constraint WHERE conname = 'ftth_odcs_otb_fkey') = 2 THEN
        ALTER TABLE ftth_odcs DROP CONSTRAINT ftth_odcs_otb_fkey;
        ALTER TABLE ftth_odcs ADD CONSTRAINT ftth_odcs_otb_fkey FOREIGN KEY (otb_id) REFERENCES ftth_otbs (id) ON DELETE RESTRICT;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION ftth_odp_olts(p_odp_id INTEGER) RETURNS TEXT[] LANGUAGE sql STABLE AS $$
    WITH RECURSIVE below AS (       -- the ODP and those behind it
        SELECT p_odp_id AS id UNION SELECT o.id FROM odps o JOIN below b ON o.parent_odp_id = b.id)
    SELECT COALESCE(array_agg(x.olt_id ORDER BY x.olt_id), '{}') FROM (
        SELECT a.olt_id FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE o.id = p_odp_id AND a.olt_id IS NOT NULL
        UNION SELECT c.olt_id FROM ftth_customers c JOIN below b ON c.odp_id = b.id
        UNION SELECT u.olt_id FROM onus u JOIN below b ON u.odp_id = b.id) x
$$;
CREATE OR REPLACE FUNCTION ftth_odc_olts(p_odc_id INTEGER) RETURNS TEXT[] LANGUAGE sql STABLE AS $$
    SELECT COALESCE(array_agg(x.olt_id ORDER BY x.olt_id), '{}') FROM (
        SELECT d.olt_id FROM ftth_odcs d WHERE d.id = p_odc_id AND d.olt_id IS NOT NULL
        UNION SELECT unnest(ftth_odp_olts(o.id)) FROM odps o WHERE o.odc_id = p_odc_id) x
$$;
CREATE OR REPLACE FUNCTION ftth_otb_olts(p_otb_id INTEGER) RETURNS TEXT[] LANGUAGE sql STABLE AS $$
    SELECT COALESCE(array_agg(x.olt_id ORDER BY x.olt_id), '{}') FROM (
        SELECT t.olt_id FROM ftth_otbs t WHERE t.id = p_otb_id AND t.olt_id IS NOT NULL
        UNION SELECT unnest(ftth_odc_olts(d.id)) FROM ftth_odcs d WHERE d.otb_id = p_otb_id) x
$$;

-- Poles, closures, servers (POP), cable slack and anything else with a position.
CREATE TABLE IF NOT EXISTS ftth_points (
    id          SERIAL PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('closure', 'pole', 'pop', 'slack', 'other')),
    name        TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 128),
    type_label  TEXT CHECK (type_label IS NULL OR length(type_label) <= 64),      -- what an "other" is called
    area_id     INTEGER REFERENCES olt_areas (id) ON DELETE SET NULL,
    latitude    DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude   DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    notes       TEXT CHECK (notes IS NULL OR length(notes) <= 4000),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ftth_points_kind ON ftth_points (kind, lower(name));

-- Cables: the drawn line, and the boxes at both ends when they are known.
CREATE TABLE IF NOT EXISTS ftth_cables (
    id          SERIAL PRIMARY KEY,
    name        TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 128),
    cable_type  TEXT CHECK (cable_type IS NULL OR length(cable_type) <= 64),      -- e.g. NANOTUBE 4C
    core_count  INTEGER CHECK (core_count IS NULL OR core_count BETWEEN 1 AND 1000),
    path        JSONB NOT NULL CHECK (jsonb_typeof(path) = 'array'),              -- [[latitude, longitude], ...]
    length_m    INTEGER NOT NULL CHECK (length_m >= 0),                           -- along the line on the map
    from_kind   TEXT CHECK (from_kind IS NULL OR from_kind IN ('otb', 'odc', 'odp', 'point')),
    from_id     INTEGER,
    to_kind     TEXT CHECK (to_kind IS NULL OR to_kind IN ('otb', 'odc', 'odp', 'point')),
    to_id       INTEGER,
    notes       TEXT CHECK (notes IS NULL OR length(notes) <= 4000),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ftth_cables_ends CHECK ((from_kind IS NULL) = (from_id IS NULL) AND (to_kind IS NULL) = (to_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_ftth_cables_from ON ftth_cables (from_kind, from_id);
CREATE INDEX IF NOT EXISTS idx_ftth_cables_to   ON ftth_cables (to_kind, to_id);

-- A deleted box leaves the cable, without that end.
CREATE OR REPLACE FUNCTION ftth_release_cables() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE ftth_cables SET from_kind = NULL, from_id = NULL WHERE from_kind = TG_ARGV[0] AND from_id = OLD.id;
    UPDATE ftth_cables SET to_kind = NULL, to_id = NULL WHERE to_kind = TG_ARGV[0] AND to_id = OLD.id;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_cables_otb   AFTER DELETE ON ftth_otbs   FOR EACH ROW EXECUTE FUNCTION ftth_release_cables('otb');
CREATE OR REPLACE TRIGGER trg_ftth_cables_odc   AFTER DELETE ON ftth_odcs   FOR EACH ROW EXECUTE FUNCTION ftth_release_cables('odc');
CREATE OR REPLACE TRIGGER trg_ftth_cables_odp   AFTER DELETE ON odps        FOR EACH ROW EXECUTE FUNCTION ftth_release_cables('odp');
CREATE OR REPLACE TRIGGER trg_ftth_cables_point AFTER DELETE ON ftth_points FOR EACH ROW EXECUTE FUNCTION ftth_release_cables('point');

COMMIT;


-- ============================================================
-- New installations (2026-12-31).
--
-- SA(HAL) prepares the client (plan, PPPoE login) and gives an installation
-- job; the team registers the ONU from the job. How it is registered on a ZTE
-- OLT comes from the registration profile of the plan. The names in it are
-- those of the OLT, and are checked there before every registration.
-- ============================================================
CREATE TABLE IF NOT EXISTS registration_profiles (
    id            SERIAL PRIMARY KEY,
    name          TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 64),
    onu_type      TEXT NOT NULL,
    tcont_profile TEXT NOT NULL,                -- upload
    down_profile  TEXT NOT NULL,                -- download
    vlan          INTEGER NOT NULL CHECK (vlan BETWEEN 1 AND 4094),
    vlan_profile  TEXT,                         -- only for ZTE ONUs, which get the PPPoE login from the OLT
    lan_port      TEXT NOT NULL DEFAULT 'veip_1' CHECK (lan_port IN ('veip_1', 'eth_0/1', 'none')),    -- only for the other ONUs
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_registration_profiles_name ON registration_profiles (lower(name));
ALTER TABLE service_plans ADD COLUMN IF NOT EXISTS registration_profile_id INTEGER REFERENCES registration_profiles (id) ON DELETE RESTRICT;

-- The login the ONU gets when it is registered. The password is encrypted.
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS pppoe_login TEXT;
ALTER TABLE ftth_customers ADD COLUMN IF NOT EXISTS pppoe_secret TEXT;

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'repair';
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_type_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_type_check CHECK (type IN ('installation', 'repair', 'other'));
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS onu_serial TEXT;              -- the ONU registered from this job
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS onu_registered_at TIMESTAMPTZ;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS onu_registered_by TEXT;


-- ============================================================
-- Cables with their fibre cores, POP areas and house pictures (2027-01-02).
--
-- POP area: an area of the user and device management (table areas). An area
-- of the map (olt_areas) belongs to one: that of its OLT when it has one, else
-- pop_area_id. Without one only SA(HAL) sees what is in it.
--
-- A cable is the sheath with its path; its cores are in ftth_cores. A point of
-- the path is [latitude, longitude] or [latitude, longitude, pole id]. What a
-- cable is fixed to takes it along when it moves. One core = a drop core.
-- ============================================================
BEGIN;

ALTER TABLE olt_areas ADD COLUMN IF NOT EXISTS pop_area_id INTEGER REFERENCES areas (id) ON DELETE SET NULL;

ALTER TABLE ftth_cables ADD COLUMN IF NOT EXISTS area_id INTEGER REFERENCES olt_areas (id) ON DELETE SET NULL;   -- only while an end is not known
ALTER TABLE ftth_cables ADD COLUMN IF NOT EXISTS path_edited BOOLEAN NOT NULL DEFAULT false;     -- drawn by a user: an import leaves it alone
ALTER TABLE ftth_cables ADD COLUMN IF NOT EXISTS snapped BOOLEAN NOT NULL DEFAULT false;         -- put on the poles (cableService.adopt)
ALTER TABLE ftth_cables DROP CONSTRAINT IF EXISTS ftth_cables_to_kind_check;
ALTER TABLE ftth_cables ADD CONSTRAINT ftth_cables_to_kind_check CHECK (to_kind IS NULL OR to_kind IN ('otb', 'odc', 'odp', 'point', 'customer'));

-- Cores. to: the box or client the core feeds. from: where its light comes
-- from: a port of a box, or (from_core_id) a core of another cable joined to
-- it at that place. For a core that feeds an ODP or a client the source is
-- written down with the ODP or client; the triggers below copy it here.
CREATE TABLE IF NOT EXISTS ftth_cores (
    id           SERIAL PRIMARY KEY,
    cable_id     INTEGER NOT NULL REFERENCES ftth_cables (id) ON DELETE CASCADE,
    number       INTEGER NOT NULL CHECK (number BETWEEN 1 AND 9999),
    tube         INTEGER CHECK (tube IS NULL OR tube BETWEEN 1 AND 100),
    color        TEXT NOT NULL CHECK (color IN ('blue', 'orange', 'green', 'brown', 'grey', 'white', 'red', 'black', 'yellow', 'violet', 'pink', 'aqua')),
    from_kind    TEXT CHECK (from_kind IS NULL OR from_kind IN ('otb', 'odc', 'odp', 'point')),
    from_id      INTEGER,
    from_port    INTEGER CHECK (from_port IS NULL OR from_port BETWEEN 1 AND 1024),
    from_core_id INTEGER REFERENCES ftth_cores (id) ON DELETE SET NULL,
    to_kind      TEXT CHECK (to_kind IS NULL OR to_kind IN ('otb', 'odc', 'odp', 'point', 'customer')),
    to_id        INTEGER,
    notes        TEXT CHECK (notes IS NULL OR length(notes) <= 500),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ftth_cores_number_key UNIQUE (cable_id, number) DEFERRABLE INITIALLY IMMEDIATE,
    CONSTRAINT ftth_cores_ends CHECK ((from_kind IS NULL) = (from_id IS NULL) AND (to_kind IS NULL) = (to_id IS NULL)
        AND (from_port IS NULL OR from_kind IS NOT NULL) AND (from_core_id IS NULL OR from_port IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ftth_cores_to ON ftth_cores (to_kind, to_id) WHERE to_kind IN ('odp', 'customer');
CREATE UNIQUE INDEX IF NOT EXISTS uq_ftth_cores_joint ON ftth_cores (from_core_id) WHERE from_core_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ftth_cores_port ON ftth_cores (from_kind, from_id, from_port) WHERE from_port IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ftth_cores_from ON ftth_cores (from_kind, from_id);

CREATE OR REPLACE FUNCTION ftth_core_color(n INTEGER) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
    SELECT (ARRAY['blue', 'orange', 'green', 'brown', 'grey', 'white', 'red', 'black', 'yellow', 'violet', 'pink', 'aqua'])[(n - 1) % 12 + 1]
$$;

-- The first core of a chain of joined cores, and the last.
CREATE OR REPLACE FUNCTION ftth_core_root(p_core INTEGER) RETURNS INTEGER LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up AS (SELECT id, from_core_id FROM ftth_cores WHERE id = p_core
        UNION SELECT c.id, c.from_core_id FROM ftth_cores c JOIN up ON c.id = up.from_core_id)
    SELECT id FROM up WHERE from_core_id IS NULL
$$;
CREATE OR REPLACE FUNCTION ftth_core_last(p_core INTEGER) RETURNS INTEGER LANGUAGE sql STABLE AS $$
    WITH RECURSIVE down AS (SELECT p_core AS id UNION SELECT c.id FROM ftth_cores c JOIN down ON c.from_core_id = down.id)
    SELECT d.id FROM down d WHERE NOT EXISTS (SELECT 1 FROM ftth_cores c WHERE c.from_core_id = d.id)
$$;

-- Metres along a path (same formula and radius as utils/geo.js).
CREATE OR REPLACE FUNCTION ftth_path_length(p_path JSONB) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$
    SELECT COALESCE(round(sum(2 * 6371008.8 * asin(least(1, sqrt(
               power(sin(radians(b.lat - a.lat) / 2), 2) + cos(radians(a.lat)) * cos(radians(b.lat)) * power(sin(radians(b.lng - a.lng) / 2), 2)))))), 0)::int
      FROM (SELECT n, (p ->> 0)::float8 AS lat, (p ->> 1)::float8 AS lng FROM jsonb_array_elements(p_path) WITH ORDINALITY AS x (p, n)) a
      JOIN (SELECT n, (p ->> 0)::float8 AS lat, (p ->> 1)::float8 AS lng FROM jsonb_array_elements(p_path) WITH ORDINALITY AS x (p, n)) b ON b.n = a.n + 1
$$;

-- The area of the nearest ODP or ODC: for what has no area of its own.
CREATE OR REPLACE FUNCTION ftth_area_near(p_lat FLOAT8, p_lng FLOAT8) RETURNS INTEGER LANGUAGE sql STABLE AS $$
    SELECT b.area_id FROM (SELECT area_id, latitude, longitude FROM odps UNION ALL SELECT area_id, latitude, longitude FROM ftth_odcs) b
      JOIN olt_areas a ON a.id = b.area_id
     WHERE b.latitude IS NOT NULL AND p_lat IS NOT NULL
     ORDER BY power(b.latitude - p_lat, 2) + power((b.longitude - p_lng) * cos(radians(p_lat)), 2) LIMIT 1
$$;
CREATE OR REPLACE FUNCTION ftth_fill_area() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.area_id IS NULL THEN NEW.area_id := ftth_area_near(NEW.latitude, NEW.longitude); END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_points_area BEFORE INSERT OR UPDATE OF area_id, latitude, longitude ON ftth_points FOR EACH ROW EXECUTE FUNCTION ftth_fill_area();
CREATE OR REPLACE TRIGGER trg_ftth_odcs_area BEFORE INSERT OR UPDATE OF area_id, latitude, longitude ON ftth_odcs FOR EACH ROW EXECUTE FUNCTION ftth_fill_area();
CREATE OR REPLACE TRIGGER trg_ftth_otbs_area BEFORE INSERT OR UPDATE OF area_id, latitude, longitude ON ftth_otbs FOR EACH ROW EXECUTE FUNCTION ftth_fill_area();

CREATE OR REPLACE FUNCTION ftth_cable_before() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.length_m := ftth_path_length(NEW.path);
    NEW.area_id := CASE WHEN NEW.from_kind IS NULL OR NEW.to_kind IS NULL
        THEN ftth_area_near((NEW.path #>> '{0,0}')::float8, (NEW.path #>> '{0,1}')::float8) END;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_cables_before BEFORE INSERT OR UPDATE OF path, from_kind, to_kind, area_id ON ftth_cables
    FOR EACH ROW EXECUTE FUNCTION ftth_cable_before();

-- As many cores as the cable has, with the usual colours; 12 in a tube. Cores
-- in use are never removed.
CREATE OR REPLACE FUNCTION ftth_make_cores() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    have INTEGER;
BEGIN
    IF NEW.core_count IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT count(*) INTO have FROM ftth_cores WHERE cable_id = NEW.id;
    IF have < NEW.core_count THEN
        INSERT INTO ftth_cores (cable_id, number, tube, color)
        SELECT NEW.id, n, CASE WHEN NEW.core_count > 12 THEN (n - 1) / 12 + 1 END, ftth_core_color(n)
          FROM generate_series(1, 9999) n
         WHERE NOT EXISTS (SELECT 1 FROM ftth_cores c WHERE c.cable_id = NEW.id AND c.number = n)
         ORDER BY n LIMIT NEW.core_count - have;
        IF NEW.core_count > 12 AND have > 0 AND have <= 12 THEN
            UPDATE ftth_cores SET tube = (number - 1) / 12 + 1 WHERE cable_id = NEW.id AND tube IS NULL AND number <= 1200;
        END IF;
    ELSIF have > NEW.core_count THEN
        DELETE FROM ftth_cores WHERE id IN (
            SELECT c.id FROM ftth_cores c
             WHERE c.cable_id = NEW.id AND c.from_kind IS NULL AND c.to_kind IS NULL AND NOT EXISTS (SELECT 1 FROM ftth_cores j WHERE j.from_core_id = c.id)
             ORDER BY c.number DESC LIMIT have - NEW.core_count);
        IF (SELECT count(*) FROM ftth_cores WHERE cable_id = NEW.id) > NEW.core_count THEN
            RAISE EXCEPTION 'Cable % has more than % cores in use', NEW.id, NEW.core_count USING ERRCODE = '23514', CONSTRAINT = 'ftth_cores_in_use';
        END IF;
    END IF;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_cables_cores AFTER INSERT OR UPDATE OF core_count ON ftth_cables FOR EACH ROW EXECUTE FUNCTION ftth_make_cores();
INSERT INTO ftth_cores (cable_id, number, tube, color)
SELECT c.id, n, CASE WHEN c.core_count > 12 THEN (n - 1) / 12 + 1 END, ftth_core_color(n)
  FROM ftth_cables c, generate_series(1, c.core_count) n
 WHERE c.core_count IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ftth_cores x WHERE x.cable_id = c.id);

-- Where an ODP gets its light from: an ODC or another ODP, never both, and a
-- port only together with its box.
CREATE OR REPLACE FUNCTION ftth_odp_feed_before() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.odc_id IS NOT NULL AND NEW.odc_id IS DISTINCT FROM OLD.odc_id AND NEW.parent_odp_id IS NOT DISTINCT FROM OLD.parent_odp_id THEN
            NEW.parent_odp_id := NULL;
        END IF;
        -- A port number belongs to one box.
        IF (NEW.odc_id, NEW.parent_odp_id) IS DISTINCT FROM (OLD.odc_id, OLD.parent_odp_id) AND NEW.feed_port IS NOT DISTINCT FROM OLD.feed_port THEN
            NEW.feed_port := NULL;
        END IF;
    END IF;
    IF NEW.parent_odp_id IS NOT NULL THEN
        IF NEW.odc_id IS NOT NULL THEN
            RAISE EXCEPTION 'An ODP hangs on an ODC or on another ODP' USING ERRCODE = '23514', CONSTRAINT = 'ftth_odp_one_source';
        END IF;
        IF EXISTS (WITH RECURSIVE up AS (SELECT NEW.parent_odp_id AS id UNION SELECT o.parent_odp_id FROM odps o JOIN up ON o.id = up.id WHERE o.parent_odp_id IS NOT NULL)
                   SELECT 1 FROM up WHERE id = NEW.id) THEN
            RAISE EXCEPTION 'ODP % would hang on itself', NEW.id USING ERRCODE = '23514', CONSTRAINT = 'ftth_odp_loop';
        END IF;
    ELSIF NEW.odc_id IS NULL THEN
        NEW.feed_port := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_odps_feed_before BEFORE INSERT OR UPDATE OF odc_id, parent_odp_id, feed_port ON odps FOR EACH ROW EXECUTE FUNCTION ftth_odp_feed_before();

CREATE OR REPLACE FUNCTION ftth_odp_feed_after() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    size INTEGER;
    feed INTEGER;
BEGIN
    IF NEW.parent_odp_id IS NOT NULL THEN
        PERFORM ftth_assert_odp_capacity(NEW.parent_odp_id);
        IF EXISTS (SELECT 1 FROM ftth_customers WHERE odp_id = NEW.parent_odp_id AND odp_port = NEW.feed_port) THEN
            RAISE EXCEPTION 'Port % is used by a client', NEW.feed_port USING ERRCODE = '23514', CONSTRAINT = 'ftth_feed_port_taken';
        END IF;
        SELECT splitter_ports INTO size FROM odps WHERE id = NEW.parent_odp_id;
    ELSIF NEW.odc_id IS NOT NULL THEN
        SELECT capacity_ports INTO size FROM ftth_odcs WHERE id = NEW.odc_id;
    END IF;
    IF NEW.feed_port > size THEN
        RAISE EXCEPTION 'Port % does not exist there', NEW.feed_port USING ERRCODE = '23514', CONSTRAINT = 'ftth_feed_port_in_range';
    END IF;
    SELECT id INTO feed FROM ftth_cores WHERE to_kind = 'odp' AND to_id = NEW.id;
    IF feed IS NOT NULL THEN
        UPDATE ftth_cores SET from_kind = CASE WHEN NEW.odc_id IS NOT NULL THEN 'odc' WHEN NEW.parent_odp_id IS NOT NULL THEN 'odp' END,
               from_id = COALESCE(NEW.odc_id, NEW.parent_odp_id), from_port = NEW.feed_port, updated_at = now()
         WHERE id = ftth_core_root(feed);
    END IF;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_odps_feed_after AFTER INSERT OR UPDATE OF odc_id, parent_odp_id, feed_port ON odps FOR EACH ROW EXECUTE FUNCTION ftth_odp_feed_after();

-- The ODC an ODP hangs on, also through other ODPs.
CREATE OR REPLACE FUNCTION ftth_odp_odc(p_odp_id INTEGER) RETURNS INTEGER LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up AS (SELECT id, parent_odp_id, odc_id FROM odps WHERE id = p_odp_id
        UNION SELECT o.id, o.parent_odp_id, o.odc_id FROM odps o JOIN up ON o.id = up.parent_odp_id)
    SELECT odc_id FROM up WHERE odc_id IS NOT NULL LIMIT 1
$$;

-- Port numbers in use on an ODP: by clients, and by ODPs behind it.
CREATE OR REPLACE FUNCTION ftth_odp_taken(p_odp_id INTEGER) RETURNS INTEGER[] LANGUAGE sql STABLE AS $$
    SELECT COALESCE(array_agg(x.port ORDER BY x.port), '{}') FROM (
        SELECT odp_port AS port FROM ftth_customers WHERE odp_id = p_odp_id AND odp_port IS NOT NULL
        UNION SELECT feed_port FROM odps WHERE parent_odp_id = p_odp_id AND feed_port IS NOT NULL) x
$$;

-- The drop core of a client goes with its place on the ODP: another ODP needs
-- another cable.
CREATE OR REPLACE FUNCTION ftth_customer_cable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        DELETE FROM ftth_cables WHERE to_kind = 'customer' AND to_id = OLD.id;
    ELSIF NEW.odp_id IS DISTINCT FROM OLD.odp_id THEN
        DELETE FROM ftth_cables WHERE to_kind = 'customer' AND to_id = NEW.id;
    ELSIF NEW.odp_port IS DISTINCT FROM OLD.odp_port THEN
        UPDATE ftth_cores SET from_port = NEW.odp_port, updated_at = now() WHERE to_kind = 'customer' AND to_id = NEW.id AND from_core_id IS NULL;
    END IF;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_customers_cable AFTER DELETE OR UPDATE OF odp_id, odp_port ON ftth_customers FOR EACH ROW EXECUTE FUNCTION ftth_customer_cable();

-- A deleted box leaves the cores too (the cables: see above). A deleted pole
-- leaves a turning point.
CREATE OR REPLACE FUNCTION ftth_release_cores() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE ftth_cores SET from_kind = NULL, from_id = NULL, from_port = NULL, from_core_id = NULL, updated_at = now() WHERE from_kind = TG_ARGV[0] AND from_id = OLD.id;
    UPDATE ftth_cores SET to_kind = NULL, to_id = NULL, updated_at = now() WHERE to_kind = TG_ARGV[0] AND to_id = OLD.id;
    IF TG_ARGV[0] = 'point' THEN
        UPDATE ftth_cables SET path = (SELECT jsonb_agg(CASE WHEN p -> 2 = to_jsonb(OLD.id) THEN p - 2 ELSE p END ORDER BY n) FROM jsonb_array_elements(path) WITH ORDINALITY AS x (p, n))
         WHERE jsonb_path_exists(path, 'strict $[*] ? (@[2] == $id)', jsonb_build_object('id', OLD.id));
    END IF;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_cores_otb   AFTER DELETE ON ftth_otbs   FOR EACH ROW EXECUTE FUNCTION ftth_release_cores('otb');
CREATE OR REPLACE TRIGGER trg_ftth_cores_odc   AFTER DELETE ON ftth_odcs   FOR EACH ROW EXECUTE FUNCTION ftth_release_cores('odc');
CREATE OR REPLACE TRIGGER trg_ftth_cores_odp   AFTER DELETE ON odps        FOR EACH ROW EXECUTE FUNCTION ftth_release_cores('odp');
CREATE OR REPLACE TRIGGER trg_ftth_cores_point AFTER DELETE ON ftth_points FOR EACH ROW EXECUTE FUNCTION ftth_release_cores('point');

-- A cable goes along with its boxes and poles.
CREATE OR REPLACE FUNCTION ftth_move_cables() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    here JSONB := jsonb_build_array(NEW.latitude, NEW.longitude);
BEGIN
    UPDATE ftth_cables SET path = jsonb_set(path, '{0}', here), updated_at = now() WHERE from_kind = TG_ARGV[0] AND from_id = NEW.id;
    UPDATE ftth_cables SET path = jsonb_set(path, '{-1}', here), updated_at = now() WHERE to_kind = TG_ARGV[0] AND to_id = NEW.id;
    IF TG_ARGV[0] = 'point' THEN
        UPDATE ftth_cables SET updated_at = now(), path = (SELECT jsonb_agg(CASE WHEN p -> 2 = to_jsonb(NEW.id) THEN here || to_jsonb(NEW.id) ELSE p END ORDER BY n) FROM jsonb_array_elements(path) WITH ORDINALITY AS x (p, n))
         WHERE jsonb_path_exists(path, 'strict $[*] ? (@[2] == $id)', jsonb_build_object('id', NEW.id));
    END IF;
    RETURN NULL;
END $$;
DO $$
DECLARE
    x RECORD;
BEGIN
    FOR x IN SELECT * FROM (VALUES ('ftth_otbs', 'otb'), ('ftth_odcs', 'odc'), ('odps', 'odp'), ('ftth_points', 'point'), ('ftth_customers', 'customer')) v (tab, kind) LOOP
        EXECUTE format('CREATE OR REPLACE TRIGGER trg_ftth_move_cables AFTER UPDATE OF latitude, longitude ON %I FOR EACH ROW
            WHEN (NEW.latitude IS NOT NULL AND (NEW.latitude, NEW.longitude) IS DISTINCT FROM (OLD.latitude, OLD.longitude)) EXECUTE FUNCTION ftth_move_cables(%L)', x.tab, x.kind);
    END LOOP;
END $$;

-- What was there before gets its area now (the triggers fill it in).
UPDATE ftth_odcs SET area_id = NULL WHERE area_id IS NULL AND latitude IS NOT NULL;
UPDATE ftth_otbs SET area_id = NULL WHERE area_id IS NULL AND latitude IS NOT NULL;
UPDATE ftth_points SET area_id = NULL WHERE area_id IS NULL;
UPDATE ftth_cables SET area_id = NULL WHERE area_id IS NULL AND (from_kind IS NULL OR to_kind IS NULL);

-- Pictures of the client's house. In the database, like those of the jobs.
CREATE TABLE IF NOT EXISTS customer_files (
    id            SERIAL PRIMARY KEY,
    customer_id   INTEGER NOT NULL REFERENCES ftth_customers (id) ON DELETE CASCADE,
    mime          TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
    size          INTEGER NOT NULL,
    data          BYTEA NOT NULL,
    uploaded_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
    uploaded_name TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_customer_files_customer ON customer_files (customer_id);

COMMIT;
