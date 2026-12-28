-- ============================================================================
-- FTTH Map phase 2B: OTB, ODC, customers, and the ODP -> ODC link.
--
-- Approved for production on 2026-12-27. The same statements are at the end of
-- src/db/schema.sql, which the installer and `nms update` apply; this file is
-- kept as the record of the change.
-- Design and decisions: FTTH_PHASE_2B_SCHEMA.md. Undo: 2026-12-ftth-2b.rollback.sql
--
-- Rules:
--  * additive only: three new tables + one nullable column on odps;
--  * no second ODP table: ODPs stay in `odps`, ONU->ODP stays in onus.odp_id;
--  * every parent link is optional (NULL = "not known yet") and set only by an
--    operator; nothing here derives a link from distance or PON numbers;
--  * deleting an OTB, ODC or ODP never deletes or silently unlinks children:
--    ON DELETE RESTRICT, the API answers 409 and lists what is attached;
--  * coordinates: both NULL (unknown) or a valid pair; (0,0) is rejected;
--  * revision 1 (bottom of file): no customer/ONU ODP conflict, slot capacity
--    and splitter changes enforced under a row lock, OLT dependents query.
-- Idempotent: safe to run twice.
-- ============================================================================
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

-- odps has no olt_id (it is reached through olt_areas), so "the ODC belongs to
-- the same OLT as the ODP" needs a trigger. It only acts when odc_id is set,
-- which existing Topology code never does, so existing behaviour is unchanged.
CREATE OR REPLACE FUNCTION ftth_check_odp_odc_olt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    odp_olt TEXT;
    odc_olt TEXT;
BEGIN
    IF NEW.odc_id IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT olt_id INTO odp_olt FROM olt_areas WHERE id = NEW.area_id;
    SELECT olt_id INTO odc_olt FROM ftth_odcs WHERE id = NEW.odc_id;
    IF odc_olt IS DISTINCT FROM odp_olt THEN
        RAISE EXCEPTION 'ODC % belongs to OLT %, ODP area belongs to OLT %', NEW.odc_id, odc_olt, odp_olt
            USING ERRCODE = '23514', CONSTRAINT = 'odps_odc_same_olt';
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_odps_odc_same_olt
    BEFORE INSERT OR UPDATE OF odc_id, area_id ON odps
    FOR EACH ROW EXECUTE FUNCTION ftth_check_odp_odc_olt();

-- An ODC must not move to another OLT while ODPs hang off it.
CREATE OR REPLACE FUNCTION ftth_check_odc_olt_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.olt_id IS DISTINCT FROM OLD.olt_id AND EXISTS (SELECT 1 FROM odps WHERE odc_id = OLD.id) THEN
        RAISE EXCEPTION 'ODC % has ODPs attached; its OLT cannot change', OLD.id
            USING ERRCODE = '23514', CONSTRAINT = 'ftth_odcs_olt_locked';
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_odcs_olt_locked
    BEFORE UPDATE OF olt_id ON ftth_odcs
    FOR EACH ROW EXECUTE FUNCTION ftth_check_odc_olt_change();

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
--  * A customer and its bound ONU can never point at two different ODPs.
--    NULL on either side is "not known" and is not a conflict.
--  * These checks need READ COMMITTED (PostgreSQL's and the NMS's default);
--    under REPEATABLE READ / SERIALIZABLE they refuse instead of guessing.
-- ============================================================================

-- Slots in use on one ODP (single source of truth; also for the API/UI later).
CREATE OR REPLACE FUNCTION ftth_odp_used(p_odp_id INTEGER) RETURNS INTEGER LANGUAGE sql STABLE AS $$
    SELECT ((SELECT count(*) FROM ftth_customers c WHERE c.odp_id = p_odp_id)
          + (SELECT count(*) FROM onus u
              WHERE u.odp_id = p_odp_id
                AND NOT EXISTS (SELECT 1 FROM ftth_customers c
                                 WHERE c.olt_id = u.olt_id AND c.onu_index = u.onu_index AND c.odp_id = p_odp_id)))::int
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

-- ---------------------------------------------------------------- customers: BEFORE (same OLT, no ODP conflict)
CREATE OR REPLACE FUNCTION ftth_check_customer_odp() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    odp_olt TEXT;
    onu_odp INTEGER;
BEGIN
    IF NEW.odp_id IS NOT NULL THEN
        SELECT a.olt_id INTO odp_olt FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE o.id = NEW.odp_id;
        IF odp_olt IS DISTINCT FROM NEW.olt_id THEN
            RAISE EXCEPTION 'ODP % belongs to OLT %, customer to OLT %', NEW.odp_id, odp_olt, NEW.olt_id
                USING ERRCODE = '23514', CONSTRAINT = 'ftth_customers_odp_same_olt';
        END IF;
    END IF;
    IF NEW.onu_index IS NOT NULL THEN
        -- FOR SHARE: a concurrent change of this ONU's ODP waits for us (and vice versa).
        SELECT odp_id INTO onu_odp FROM onus WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index FOR SHARE;
        IF NEW.odp_id IS NOT NULL AND onu_odp IS NOT NULL AND onu_odp <> NEW.odp_id THEN
            RAISE EXCEPTION 'ONU % is linked to ODP %, customer % to ODP %; resolve the conflict first',
                    NEW.onu_index, onu_odp, NEW.customer_code, NEW.odp_id
                USING ERRCODE = '23514', CONSTRAINT = 'ftth_customer_onu_odp_conflict';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_customers_odp
    BEFORE INSERT OR UPDATE OF odp_id, odp_port, olt_id, onu_index ON ftth_customers
    FOR EACH ROW EXECUTE FUNCTION ftth_check_customer_odp();

-- ---------------------------------------------------------------- customers: AFTER (port range + capacity, under lock)
CREATE OR REPLACE FUNCTION ftth_check_customer_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    onu_changed BOOLEAN;
    new_onu_odp INTEGER;
    old_onu_odp INTEGER;
    x           INTEGER;
    size        INTEGER;
    before_n    INTEGER;
    after_n     INTEGER;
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
        SELECT odp_id INTO new_onu_odp FROM onus WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index;
    END IF;
    IF TG_OP = 'UPDATE' AND onu_changed AND OLD.onu_index IS NOT NULL THEN
        SELECT odp_id INTO old_onu_odp FROM onus WHERE olt_id = OLD.olt_id AND onu_index = OLD.onu_index;
    END IF;

    -- Every ODP this row touches, in id order (consistent lock order).
    FOR x IN SELECT DISTINCT v FROM unnest(ARRAY[NEW.odp_id, new_onu_odp, old_onu_odp]) AS v WHERE v IS NOT NULL ORDER BY v LOOP
        PERFORM ftth_require_read_committed();
        SELECT splitter_ports INTO size FROM odps WHERE id = x FOR NO KEY UPDATE;
        IF size IS NULL THEN
            CONTINUE;
        END IF;
        IF NEW.odp_id = x AND NEW.odp_port IS NOT NULL AND NEW.odp_port > size THEN
            RAISE EXCEPTION 'Port % does not exist on ODP % (1:%)', NEW.odp_port, x, size
                USING ERRCODE = '23514', CONSTRAINT = 'ftth_customers_port_in_range';
        END IF;
        -- Slots this change takes on ODP x before/after: the customer+ONU pair
        -- counts once if either points at x; an ONU on its own counts if it is on x.
        before_n := 0;
        after_n  := 0;
        IF TG_OP = 'UPDATE' AND (OLD.odp_id = x OR (NOT onu_changed AND new_onu_odp = x) OR old_onu_odp = x) THEN
            before_n := before_n + 1;
        END IF;
        IF onu_changed AND new_onu_odp = x THEN
            before_n := before_n + 1;             -- the newly bound ONU was counted on its own
        END IF;
        IF NEW.odp_id = x OR new_onu_odp = x THEN
            after_n := after_n + 1;
        END IF;
        IF onu_changed AND old_onu_odp = x THEN
            after_n := after_n + 1;               -- the released ONU now counts on its own
        END IF;
        IF after_n > before_n THEN
            used := ftth_odp_used(x);
            IF used > size THEN
                RAISE EXCEPTION 'ODP % is full: % of % ports would be in use', x, used, size
                    USING ERRCODE = '23514', CONSTRAINT = 'ftth_odp_capacity';
            END IF;
        END IF;
    END LOOP;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_ftth_customers_capacity
    AFTER INSERT OR UPDATE OF odp_id, odp_port, olt_id, onu_index ON ftth_customers
    FOR EACH ROW EXECUTE FUNCTION ftth_check_customer_capacity();

-- ---------------------------------------------------------------- onus (existing table): no conflict, capacity
-- Fires only when onus.odp_id is set to a new non-NULL value (Topology "assign
-- ONU to ODP"). The automatic registry inserts (odp_id NULL), the PPPoE/ARP/VLAN
-- upserts and clearing an ODP never run these functions.
CREATE OR REPLACE FUNCTION ftth_check_onu_odp_conflict() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    cust_code TEXT;
    cust_odp  INTEGER;
BEGIN
    SELECT customer_code, odp_id INTO cust_code, cust_odp
      FROM ftth_customers WHERE olt_id = NEW.olt_id AND onu_index = NEW.onu_index;
    IF cust_odp IS NOT NULL AND cust_odp <> NEW.odp_id THEN
        RAISE EXCEPTION 'ONU % is bound to customer % on ODP %; it cannot be linked to ODP %',
                NEW.onu_index, cust_code, cust_odp, NEW.odp_id
            USING ERRCODE = '23514', CONSTRAINT = 'ftth_customer_onu_odp_conflict';
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_onus_ftth_odp_conflict
    BEFORE UPDATE OF odp_id ON onus
    FOR EACH ROW WHEN (NEW.odp_id IS NOT NULL AND NEW.odp_id IS DISTINCT FROM OLD.odp_id)
    EXECUTE FUNCTION ftth_check_onu_odp_conflict();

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

-- ---------------------------------------------------------------- odps (existing table): splitter and area changes
-- Shrinking the splitter (or setting it for the first time) may not leave more
-- slots in use than ports, nor a customer on a port that no longer exists.
-- Moving an ODP to another OLT's area is refused while customers are on it.
-- Growing the splitter, keeping it, or setting it to NULL (unknown) is free.
CREATE OR REPLACE FUNCTION ftth_check_odp_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    used     INTEGER;
    max_port INTEGER;
    new_olt  TEXT;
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
    END IF;
    IF NEW.area_id IS DISTINCT FROM OLD.area_id THEN
        SELECT olt_id INTO new_olt FROM olt_areas WHERE id = NEW.area_id;
        IF EXISTS (SELECT 1 FROM ftth_customers WHERE odp_id = NEW.id AND olt_id IS DISTINCT FROM new_olt) THEN
            RAISE EXCEPTION 'ODP % has customers of another OLT; it cannot move to area %', NEW.id, NEW.area_id
                USING ERRCODE = '23514', CONSTRAINT = 'ftth_customers_odp_same_olt';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_odps_ftth_change
    BEFORE UPDATE OF splitter_ports, area_id ON odps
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
    SELECT 'customer', c.id, c.customer_code, c.name FROM ftth_customers c WHERE c.olt_id = p_olt_id
    ORDER BY 1, 3
$$;

COMMIT;
