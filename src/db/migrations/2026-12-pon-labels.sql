-- PON labels (2026-12-23): human-readable metadata per PON port, shown on the
-- PON Monitoring page. Local NMS data only: nothing here is read from or
-- written to the OLT, and no existing table is touched.
--
-- One row per port, identified by OLT id + frame (rack/shelf) + slot + PON id.
-- olt_id is the oltlist.json id (as in vlans/ftth_*): no FK is possible.
--
-- Idempotent: running it again changes nothing. Single transaction.
BEGIN;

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

COMMIT;
