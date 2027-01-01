-- ============================================================================
-- Undo 2026-12-ftth-2b.sql, by hand. No program runs this file.
-- DESTROYS all OTB, ODC and customer rows with their pictures, all cables, poles
-- and closures, and where every ODP gets its light from.
-- Take a pg_dump first. Existing tables (odps, onus, olt_areas, ...) and their
-- data are kept; only odps.odc_id, parent_odp_id and feed_port are removed.
-- ============================================================================
BEGIN;

-- Triggers on existing tables first (dropping the new tables does not remove them).
DROP TRIGGER  IF EXISTS trg_onus_ftth_odp_conflict ON onus;
DROP TRIGGER  IF EXISTS trg_onus_ftth_capacity_ins ON onus;
DROP TRIGGER  IF EXISTS trg_onus_ftth_capacity_upd ON onus;
DROP TRIGGER  IF EXISTS trg_odps_ftth_change ON odps;
DROP TRIGGER  IF EXISTS trg_odps_odc_same_olt ON odps;
DROP TRIGGER  IF EXISTS trg_odps_feed_before ON odps;
DROP TRIGGER  IF EXISTS trg_odps_feed_after ON odps;
DROP TRIGGER  IF EXISTS trg_ftth_cores_odp ON odps;
DROP TRIGGER  IF EXISTS trg_ftth_move_cables ON odps;
DROP INDEX    IF EXISTS idx_odps_odc_id;
ALTER TABLE odps DROP COLUMN IF EXISTS odc_id, DROP COLUMN IF EXISTS parent_odp_id, DROP COLUMN IF EXISTS feed_port;

-- Jobs keep the name of their client (jobs.customer_name).
ALTER TABLE IF EXISTS jobs DROP COLUMN IF EXISTS customer_id;
DROP TABLE    IF EXISTS customer_files;
DROP TABLE    IF EXISTS ftth_cores;
DROP TABLE    IF EXISTS ftth_cables;
DROP TABLE    IF EXISTS ftth_points;
DROP TABLE    IF EXISTS ftth_customers;
DROP TABLE    IF EXISTS ftth_odcs;
DROP TABLE    IF EXISTS ftth_otbs;

DROP FUNCTION IF EXISTS ftth_olt_dependents(TEXT);
DROP FUNCTION IF EXISTS ftth_check_odp_change();
DROP FUNCTION IF EXISTS ftth_check_onu_capacity();
DROP FUNCTION IF EXISTS ftth_check_onu_odp_conflict();
DROP FUNCTION IF EXISTS ftth_check_customer_capacity();
DROP FUNCTION IF EXISTS ftth_assert_odp_capacity(INTEGER);
DROP FUNCTION IF EXISTS ftth_require_read_committed();
DROP FUNCTION IF EXISTS ftth_odp_used(INTEGER);
DROP FUNCTION IF EXISTS ftth_check_customer_odp();
DROP FUNCTION IF EXISTS ftth_check_odc_olt_change();
DROP FUNCTION IF EXISTS ftth_check_odp_odc_olt();

COMMIT;
