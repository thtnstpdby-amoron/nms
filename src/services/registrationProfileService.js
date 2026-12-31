// How the ONU of a client is registered on a ZTE OLT. A service plan has one
// of these, so that a technician only has to press "Register ONU".
'use strict';

const { pool } = require('../db/pool.js');
const { check } = require('../olt/ssh/zteConfig.js');
const { LAN_PORTS, SERVICE } = require('../olt/ssh/onuRegisterTemplates.js');

const toProfile = (r) => ({
    id: r.id, name: r.name, onuType: r.onu_type, tcontProfile: r.tcont_profile, downProfile: r.down_profile,
    vlan: r.vlan, vlanProfile: r.vlan_profile, lanPort: r.lan_port, planCount: Number(r.plan_count ?? 0)
});
const SELECT = 'SELECT r.*, (SELECT count(*) FROM service_plans p WHERE p.registration_profile_id = r.id) AS plan_count FROM registration_profiles r';

/** { values } or { error, field }. `old` fills what the request leaves out. */
function read(body, old = null) {
    const b = body && typeof body === 'object' ? body : {};
    const text = (key, fallback = '') => String((b[key] !== undefined ? b[key] : old?.[key]) ?? '').trim() || fallback;
    const name = text('name');
    if (!name || name.length > 64) return { error: 'The registration profile needs a name of at most 64 characters.', field: 'name' };
    const vlan = Number(text('vlan', String(SERVICE.vlan)));
    if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) return { error: 'The VLAN must be a number from 1 to 4094.', field: 'vlan' };
    const lanPort = text('lanPort', 'veip_1');
    if (!Object.hasOwn(LAN_PORTS, lanPort)) return { error: 'LAN port: choose veip_1, eth_0/1 or none.', field: 'lanPort' };
    if (!text('downProfile')) return { error: 'Choose the download profile.', field: 'downProfile' };
    try {
        return { values: {
            name, vlan, lanPort,
            onuType: check('onuType', text('onuType', SERVICE.onuType), 'onuType'),
            tcontProfile: check('profile', text('tcontProfile', SERVICE.tcontProfile), 'tcontProfile'),
            downProfile: check('profile', text('downProfile'), 'downProfile'),
            vlanProfile: text('vlanProfile') ? check('profile', text('vlanProfile'), 'vlanProfile') : null
        } };
    } catch (err) { return { error: err.message, field: err.field }; }
}

const list = async () => (await pool.query(`${SELECT} ORDER BY lower(r.name)`)).rows.map(toProfile);

async function get(id) {
    const { rows } = await pool.query(`${SELECT} WHERE r.id = $1`, [id]);
    return rows[0] ? toProfile(rows[0]) : null;
}

const columns = (v) => [v.name, v.onuType, v.tcontProfile, v.downProfile, v.vlan, v.vlanProfile, v.lanPort];

async function create(v) {
    const { rows } = await pool.query(
        `INSERT INTO registration_profiles (name, onu_type, tcont_profile, down_profile, vlan, vlan_profile, lan_port) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, columns(v));
    return toProfile(rows[0]);
}

async function update(id, v) {
    const { rowCount } = await pool.query(
        `UPDATE registration_profiles SET name = $2, onu_type = $3, tcont_profile = $4, down_profile = $5, vlan = $6, vlan_profile = $7, lan_port = $8, updated_at = now() WHERE id = $1`, [id, ...columns(v)]);
    return rowCount ? get(id) : null;
}

const remove = async (id) => (await pool.query('DELETE FROM registration_profiles WHERE id = $1', [id])).rowCount > 0;

module.exports = { read, list, get, create, update, remove };
