const logger = require('../utils/logger.js');
const { pool } = require('../db/pool.js');
const { isTransientDbError } = require('../utils/dbErrors.js');
const { onShutdown } = require('./shutdown.js');

// Rows per INSERT. PostgreSQL accepts at most 65535 parameters per statement.
const CHUNK_ROWS = 1000;
// Rows kept while the database is unreachable; beyond this the oldest go.
const MAX_SYSTEM_ROWS = 20000;
const MAX_INTERFACE_ROWS = 200000;

let systemBuffer = [];
let interfaceBuffer = [];
let flushing = null;

function capped(buffer, max, label) {
    if (buffer.length <= max) return buffer;
    const dropped = buffer.length - max;
    logger.error('DB', `${label} buffer exceeded ${max}, dropping oldest ${dropped} rows.`);
    return buffer.slice(dropped);
}

function queueRouterMetrics(routerId, cpuLoad, activeUsers, latestStats, interfaces) {
    // Stamped here, not by the database: a row may be written much later.
    const recordedAt = new Date();

    systemBuffer.push({
        router_id: routerId,
        cpu: latestStats?.cpu ?? cpuLoad ?? 0,
        mem: latestStats?.mem ?? 0,
        recorded_at: recordedAt,
    });
    if (systemBuffer.length > MAX_SYSTEM_ROWS * 1.1) systemBuffer = capped(systemBuffer, MAX_SYSTEM_ROWS, 'System metrics');

    if (!interfaces || interfaces.length === 0) return;

    interfaces.forEach(face => {
        interfaceBuffer.push({
            router_id: routerId,
            interface_name: face.name,
            rx_speed: face.rxSpeed || 0,
            tx_speed: face.txSpeed || 0,
            recorded_at: recordedAt,
        });
    });
    if (interfaceBuffer.length > MAX_INTERFACE_ROWS * 1.1) interfaceBuffer = capped(interfaceBuffer, MAX_INTERFACE_ROWS, 'Interface metrics');
}

function buildInsert(table, columns, rows) {
    const values = [];
    const placeholders = rows.map(row => {
        const params = columns.map(col => `$${values.push(row[col])}`);
        return `(${params.join(', ')})`;
    }).join(', ');
    return { text: `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}`, values };
}

// Writes the rows chunk by chunk. Returns the rows to try again: everything
// from the first chunk the database could not take. A chunk refused because of
// its content is dropped, since it would be refused forever.
async function insertChunks(table, columns, rows) {
    for (let i = 0; i < rows.length; i += CHUNK_ROWS) {
        const chunk = rows.slice(i, i + CHUNK_ROWS);
        const { text, values } = buildInsert(table, columns, chunk);
        try {
            await pool.query(text, values);
        } catch (err) {
            if (isTransientDbError(err)) {
                logger.error('DB', `Batch insert into ${table} failed, keeping ${rows.length - i} rows: ${err.message}`);
                return rows.slice(i);
            }
            logger.error('DB', `${table} refused ${chunk.length} rows, dropped: ${err.message}`);
        }
    }
    return [];
}

async function writeBuffers() {
    const systemBatch = systemBuffer;
    const interfaceBatch = interfaceBuffer;
    systemBuffer = [];
    interfaceBuffer = [];

    const systemLeft = await insertChunks('system_metrics', ['router_id', 'cpu', 'mem', 'recorded_at'], systemBatch);
    const interfaceLeft = await insertChunks('interface_metrics', ['router_id', 'interface_name', 'rx_speed', 'tx_speed', 'recorded_at'], interfaceBatch);

    if (systemLeft.length) systemBuffer = capped(systemLeft.concat(systemBuffer), MAX_SYSTEM_ROWS, 'System metrics');
    if (interfaceLeft.length) interfaceBuffer = capped(interfaceLeft.concat(interfaceBuffer), MAX_INTERFACE_ROWS, 'Interface metrics');
}

// One flush at a time; a call during a flush waits for it, then writes the rest.
async function flush() {
    while (flushing) await flushing;
    if (systemBuffer.length === 0 && interfaceBuffer.length === 0) return;
    flushing = writeBuffers().finally(() => { flushing = null; });
    await flushing;
}

setInterval(flush, 30000).unref();
onShutdown('Router metrics flush', flush);

module.exports = { queueRouterMetrics, flush };
