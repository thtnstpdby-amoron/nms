const { pool } = require('../db/pool.js');
const {
    OLT_RAW_METRICS_RETENTION_MS,
    OLT_HOURLY_METRICS_RETENTION_MS
} = require('../config/constants.js');

// Read-only history for one ONU, from the rows the OLT poller already writes
// (oltMetricsWriter -> olt_onu_metrics, rolled up hourly by dataRetention).
// Nothing here polls the OLT.
//
// What the stored data can honestly support:
//   - raw rows (every fast poll, kept OLT_RAW_METRICS_RETENTION_MS): RX power
//     and status per poll, so RX min/avg/max per bucket and status changes.
//   - hourly rows (kept OLT_HOURLY_METRICS_RETENTION_MS): only the hourly
//     average of rx_power_dbm, taken over every poll in that hour (online or
//     not). No status, no min/max.
// RX "at the OLT" (upstream) is not polled anywhere, so it is not returned.

const RANGES = {
    '1h': { ms: 3600e3, bucketS: 60, source: 'raw' },
    '6h': { ms: 6 * 3600e3, bucketS: 300, source: 'raw' },
    '24h': { ms: 24 * 3600e3, bucketS: 900, source: 'raw' },
    '7d': { ms: 7 * 86400e3, bucketS: 3600, source: 'hourly' },
    '30d': { ms: 30 * 86400e3, bucketS: 3600, source: 'hourly' }
};

// A gap between two stored polls longer than this is reported as "no data",
// so an OLT outage is never shown as the ONU having been in one state.
const GAP_MS = 5 * 60 * 1000;
const MAX_EVENTS = 500;

const ONU_INDEX_RE = /^\d{1,12}\.\d{1,4}$/;

function isValidRange(range) {
    return Object.prototype.hasOwnProperty.call(RANGES, range);
}

function isValidOnuIndex(index) {
    return ONU_INDEX_RE.test(String(index));
}

async function rxSeries(oltId, onuIndex, range) {
    const r = RANGES[range];

    if (r.source === 'raw') {
        // Only polls where the ONU was online: an offline ONU's RX is the last
        // stale reading and would distort min/avg.
        const { rows } = await pool.query(`
            SELECT to_timestamp(floor(extract(epoch FROM recorded_at) / $3) * $3) AS t,
                   avg(rx_power_dbm)::float8 AS avg,
                   min(rx_power_dbm)::float8 AS min,
                   max(rx_power_dbm)::float8 AS max,
                   count(*)::int AS samples
            FROM olt_onu_metrics
            WHERE olt_id = $1 AND onu_index = $2
              AND recorded_at > now() - ($4 * interval '1 millisecond')
              AND status = 'online' AND rx_power_dbm IS NOT NULL
            GROUP BY 1
            ORDER BY 1`,
        [oltId, onuIndex, r.bucketS, r.ms]);
        return rows.map(x => ({ t: x.t.toISOString(), avg: x.avg, min: x.min, max: x.max, samples: x.samples }));
    }

    const { rows } = await pool.query(`
        SELECT bucket_at AS t, rx_power_dbm::float8 AS avg
        FROM olt_onu_metrics_hourly
        WHERE olt_id = $1 AND onu_index = $2
          AND bucket_at > now() - ($3 * interval '1 millisecond')
          AND rx_power_dbm IS NOT NULL
        ORDER BY bucket_at`,
    [oltId, onuIndex, r.ms]);
    return rows.map(x => ({ t: x.t.toISOString(), avg: x.avg, min: null, max: null, samples: null }));
}

// Status changes from the raw rows. Each row is one stored poll; a change is
// the first poll whose status differs from the previous one. A long silence
// between polls is returned as a 'gap' event.
async function statusEvents(oltId, onuIndex, range) {
    const ms = Math.min(RANGES[range].ms, OLT_RAW_METRICS_RETENTION_MS);

    const { rows } = await pool.query(`
        SELECT recorded_at, status, last_offline_reason, prev_status, prev_at
        FROM (
            SELECT recorded_at, status, last_offline_reason,
                   lag(status) OVER w AS prev_status,
                   lag(recorded_at) OVER w AS prev_at
            FROM olt_onu_metrics
            WHERE olt_id = $1 AND onu_index = $2
              AND recorded_at > now() - ($3 * interval '1 millisecond')
            WINDOW w AS (ORDER BY recorded_at)
        ) s
        WHERE prev_status IS NULL
           OR prev_status IS DISTINCT FROM status
           OR recorded_at - prev_at > ($4 * interval '1 millisecond')
        ORDER BY recorded_at DESC
        LIMIT ${MAX_EVENTS + 1}`,
    [oltId, onuIndex, ms, GAP_MS]);

    const truncated = rows.length > MAX_EVENTS;
    const events = rows.slice(0, MAX_EVENTS).reverse().map(x => {
        const gap = x.prev_at && (x.recorded_at - x.prev_at) > GAP_MS;
        return {
            at: x.recorded_at.toISOString(),
            status: x.status,
            previous: x.prev_status ?? null,
            reason: x.status === 'online' ? null : (x.last_offline_reason ?? null),
            first: x.prev_status === null,
            gapBefore: gap ? { from: x.prev_at.toISOString(), to: x.recorded_at.toISOString() } : null
        };
    });

    const last = await pool.query(`
        SELECT recorded_at, status FROM olt_onu_metrics
        WHERE olt_id = $1 AND onu_index = $2
        ORDER BY recorded_at DESC LIMIT 1`, [oltId, onuIndex]);

    return {
        coverageMs: ms,
        truncated,
        events,
        lastSample: last.rows[0] ? { at: last.rows[0].recorded_at.toISOString(), status: last.rows[0].status } : null
    };
}

async function getOnuHistory(oltId, onuIndex, range) {
    const r = RANGES[range];
    const [rx, status] = await Promise.all([
        rxSeries(oltId, onuIndex, range),
        statusEvents(oltId, onuIndex, range)
    ]);

    return {
        range,
        rx: {
            source: r.source,
            bucketSeconds: r.bucketS,
            onlineOnly: r.source === 'raw',
            hasMinMax: r.source === 'raw',
            points: rx
        },
        rxAtOlt: { available: false, reason: 'Upstream RX at the OLT is not polled by this system.' },
        status,
        retention: {
            rawMs: OLT_RAW_METRICS_RETENTION_MS,
            hourlyMs: OLT_HOURLY_METRICS_RETENTION_MS
        },
        generatedAt: new Date().toISOString()
    };
}

module.exports = { getOnuHistory, isValidRange, isValidOnuIndex, RANGES };
