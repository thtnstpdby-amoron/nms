// FTTH phase 2B-3a: CSV export of one OLT's OTBs, ODCs, ODPs or customers.
//
// SELECT only. Relations are written as codes/names (otb_code, odc_code,
// odp_area + odp_name), never as internal ids, so a file can be read by
// people and, later, imported again. ODPs come from the Topology tables and
// can be exported with or without the 2B schema; OTB, ODC and customers need
// the 2B schema (the route answers NOT_ENABLED otherwise).
'use strict';

const { pool } = require('../db/pool.js');
const ftthSchema = require('./ftthSchema.js');

const KINDS = ['otb', 'odc', 'odp', 'customer'];
const NEEDS_2B = new Set(['otb', 'odc', 'customer']);

const col = (key, header = key) => ({ key, header });
const num = (v) => (v === null || v === undefined ? null : Number(v));
const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const isoDate = (v) => {
    if (v == null) return null;
    if (v instanceof Date) {
        const p = (n) => String(n).padStart(2, '0');
        return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
    }
    return String(v).slice(0, 10);
};

const COLUMNS = {
    otb: ['code', 'name', 'otb_type', 'status', 'latitude', 'longitude', 'address', 'core_capacity', 'cores_used',
        'odc_count', 'description', 'notes', 'created_at', 'updated_at'].map(k => col(k)),
    odc: ['code', 'name', 'otb_code', 'status', 'latitude', 'longitude', 'address', 'capacity_ports', 'splitter_config',
        'odp_count', 'description', 'notes', 'created_at', 'updated_at'].map(k => col(k)),
    odp: ['area', 'name', 'description', 'latitude', 'longitude', 'splitter_ports', 'used_ports', 'odc_code',
        'created_at', 'updated_at'].map(k => col(k)),
    customer: ['customer_code', 'name', 'phone', 'address', 'latitude', 'longitude', 'service_package',
        'odp_area', 'odp_name', 'odp_port', 'onu_index', 'onu_serial_snapshot', 'onu_bound_at',
        'installation_status', 'service_status', 'installed_on', 'technician_notes', 'created_at', 'updated_at'].map(k => col(k)),
};

async function exportRows(kind, oltId, db = pool) {
    if (kind === 'otb') {
        const r = await db.query(
            `SELECT t.*, (SELECT count(*) FROM ftth_odcs d WHERE d.otb_id = t.id) AS odc_count
               FROM ftth_otbs t WHERE $1 = ANY(ftth_otb_olts(t.id)) ORDER BY t.code`, [oltId]);
        return r.rows.map(x => ({
            code: x.code, name: x.name, otb_type: x.otb_type, status: x.status,
            latitude: num(x.latitude), longitude: num(x.longitude), address: x.address,
            core_capacity: num(x.core_capacity), cores_used: num(x.cores_used), odc_count: num(x.odc_count),
            description: x.description, notes: x.notes, created_at: iso(x.created_at), updated_at: iso(x.updated_at),
        }));
    }
    if (kind === 'odc') {
        const r = await db.query(
            `SELECT d.*, t.code AS otb_code, (SELECT count(*) FROM odps o WHERE o.odc_id = d.id) AS odp_count
               FROM ftth_odcs d LEFT JOIN ftth_otbs t ON t.id = d.otb_id
              WHERE $1 = ANY(ftth_odc_olts(d.id)) ORDER BY d.code`, [oltId]);
        return r.rows.map(x => ({
            code: x.code, name: x.name, otb_code: x.otb_code, status: x.status,
            latitude: num(x.latitude), longitude: num(x.longitude), address: x.address,
            capacity_ports: num(x.capacity_ports), splitter_config: x.splitter_config, odp_count: num(x.odp_count),
            description: x.description, notes: x.notes, created_at: iso(x.created_at), updated_at: iso(x.updated_at),
        }));
    }
    if (kind === 'odp') {
        const installed = await ftthSchema.isInstalled(db);
        const r = await db.query(
            `SELECT o.name, o.description, o.latitude, o.longitude, o.splitter_ports, o.created_at, o.updated_at,
                    a.name AS area_name, ${ftthSchema.usedPortsSql(installed, 'o.id')} AS used_ports,
                    ${installed ? 'dc.code' : 'NULL::text'} AS odc_code
               FROM odps o
               JOIN olt_areas a ON a.id = o.area_id
               ${installed ? 'LEFT JOIN ftth_odcs dc ON dc.id = o.odc_id' : ''}
              WHERE ${installed ? '$1 = ANY(ftth_odp_olts(o.id))' : 'a.olt_id = $1'} ORDER BY a.name, o.name`, [oltId]);
        return r.rows.map(x => ({
            area: x.area_name, name: x.name, description: x.description,
            latitude: num(x.latitude), longitude: num(x.longitude),
            splitter_ports: num(x.splitter_ports), used_ports: num(x.used_ports), odc_code: x.odc_code,
            created_at: iso(x.created_at), updated_at: iso(x.updated_at),
        }));
    }
    if (kind === 'customer') {
        const r = await db.query(
            `SELECT c.*, d.name AS odp_name, a.name AS odp_area
               FROM ftth_customers c
               LEFT JOIN odps d ON d.id = c.odp_id
               LEFT JOIN olt_areas a ON a.id = d.area_id
              WHERE c.olt_id = $1 ORDER BY c.customer_code`, [oltId]);
        return r.rows.map(x => ({
            customer_code: x.customer_code, name: x.name, phone: x.phone, address: x.address,
            latitude: num(x.latitude), longitude: num(x.longitude), service_package: x.service_package,
            odp_area: x.odp_area, odp_name: x.odp_name, odp_port: num(x.odp_port),
            onu_index: x.onu_index, onu_serial_snapshot: x.onu_serial_snapshot, onu_bound_at: iso(x.onu_bound_at),
            installation_status: x.installation_status, service_status: x.service_status,
            installed_on: isoDate(x.installed_on), technician_notes: x.technician_notes,
            created_at: iso(x.created_at), updated_at: iso(x.updated_at),
        }));
    }
    throw new Error(`unknown export kind ${kind}`);
}

// "ftth-<olt>-<kind>-20261215-1304.csv"; only safe characters.
function fileName(oltName, kind, at = new Date()) {
    const safe = String(oltName || 'olt').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'olt';
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}`;
    return `ftth-${safe}-${kind}s-${stamp}.csv`;
}

module.exports = { KINDS, NEEDS_2B, COLUMNS, exportRows, fileName };
