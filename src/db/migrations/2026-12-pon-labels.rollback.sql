-- Rollback of 2026-12-pon-labels.sql. NOT needed for an application rollback:
-- the old code never reads this table, so it can stay. Use only to remove the
-- feature completely. Refuses to run while the table still holds labels, so
-- no label is ever lost by accident (delete them in the UI first, or keep the
-- table).
BEGIN;
DO $$
BEGIN
    IF to_regclass('public.olt_pon_labels') IS NOT NULL
       AND EXISTS (SELECT 1 FROM olt_pon_labels) THEN
        RAISE EXCEPTION 'olt_pon_labels still holds % label(s); not dropped', (SELECT count(*) FROM olt_pon_labels);
    END IF;
END $$;
DROP TABLE IF EXISTS olt_pon_labels;
COMMIT;
