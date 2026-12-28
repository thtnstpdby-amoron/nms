// Backup & Restore (spec section 21 / L). Covers: database backup, app
// config backup (the OLT/device list and the .env the app actually runs
// with), manual + scheduled backup, download, and restore-with-a-safety-
// backup-first.
//
// Deliberately filesystem-first rather than DB-row-first for listing: a
// backup you can only find by querying the database you might be restoring
// *because* it's broken is a design flaw, so every backup's metadata lives
// next to the backup file itself (a sidecar .json), and listBackups() just
// reads the directory.
//
// Uses the OS's own pg_dump/pg_restore via child_process rather than a JS
// reimplementation of PostgreSQL's dump format -- that's what every
// production Postgres backup tool does, and it is the one approach that
// doesn't require guessing at anything.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { execFile } = require('child_process');
const { pool } = require('../db/pool.js');
const ftthSchema = require('./ftthSchema.js');
const { promisify } = require('util');
const logger = require('../utils/logger.js');

const execFileP = promisify(execFile);

const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, '../../backups');
const OLT_LIST_PATH = path.join(__dirname, '../data/oltlist.json');
const DEVICE_LIST_PATH = path.join(__dirname, '../data/devicelist.json');

function ensureDir() {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

// Unique even when two backups start in the same millisecond.
function timestamp() {
    return `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
}

function safeName(name) {
    // Backup filenames are generated here, never taken from user input, but
    // restore/download/delete take a filename back from the client -- so
    // this is the one place that must refuse anything that isn't exactly
    // one of the names this module itself generates.
    if (!/^[A-Za-z0-9_-]+\.backup\.tar$/.test(name)) {
        throw new Error('Invalid backup filename');
    }
    return path.join(BACKUP_DIR, name);
}

function pgEnv() {
    const missing = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'].filter(k => !process.env[k]);
    if (missing.length) throw new Error(`Cannot back up the database: missing env vars ${missing.join(', ')}`);
    return { ...process.env, PGPASSWORD: process.env.DB_PASSWORD };
}

// One backup = one directory, tar'd up at the end: db.dump (pg_dump custom
// format, includes schema + data), oltlist.json, devicelist.json, meta.json.
async function createBackup({ actor = null, kind = 'manual' } = {}) {
    ensureDir();
    const name = `${timestamp()}-${kind}`;
    const workDir = path.join(BACKUP_DIR, `.tmp-${name}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
        await execFileP('pg_dump', [
            '--host', process.env.DB_HOST,
            '--port', String(process.env.DB_PORT),
            '--username', process.env.DB_USER,
            '--format', 'custom',
            // Restoring a backup must not bring back ended sign-ins.
            '--exclude-table-data', 'app_sessions',
            '--file', path.join(workDir, 'db.dump'),
            process.env.DB_NAME
        ], { env: pgEnv(), maxBuffer: 1024 * 1024 * 64 });

        if (fs.existsSync(OLT_LIST_PATH)) fs.copyFileSync(OLT_LIST_PATH, path.join(workDir, 'oltlist.json'));
        if (fs.existsSync(DEVICE_LIST_PATH)) fs.copyFileSync(DEVICE_LIST_PATH, path.join(workDir, 'devicelist.json'));

        const meta = {
            kind, actor, createdAt: new Date().toISOString(),
            appVersion: require('../../package.json').version ?? null,
            note: kind === 'pre-restore-safety'
                ? 'Automatically taken immediately before a restore.'
                : null
        };
        fs.writeFileSync(path.join(workDir, 'meta.json'), JSON.stringify(meta, null, 2));

        const archiveName = `${name}.backup.tar`;
        const archivePath = path.join(BACKUP_DIR, archiveName);
        // tar the *contents* of workDir (via -C), not the temp directory itself.
        await execFileP('tar', ['-cf', archivePath, '-C', workDir, '.']);

        const stat = fs.statSync(archivePath);
        logger.info('BACKUP', `Created ${archiveName} (${stat.size} bytes, kind=${kind})`);
        return { filename: archiveName, sizeBytes: stat.size, ...meta };
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

function readMetaFromArchive(archivePath) {
    // Cheap enough at backup-list scale (a handful to a few dozen files) to
    // just extract meta.json into memory per file rather than maintain a
    // separate index that could drift from what's actually on disk.
    return execFileP('tar', ['-xOf', archivePath, './meta.json'])
        .then(({ stdout }) => JSON.parse(stdout))
        .catch(() => ({ kind: 'unknown', actor: null, createdAt: null }));
}

async function listBackups() {
    ensureDir();
    const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.backup.tar'));
    const out = [];
    for (const filename of files) {
        const full = path.join(BACKUP_DIR, filename);
        const stat = fs.statSync(full);
        const meta = await readMetaFromArchive(full);
        out.push({ filename, sizeBytes: stat.size, mtime: stat.mtime.toISOString(), ...meta });
    }
    out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return out;
}

function downloadPath(filename) {
    const full = safeName(filename);
    if (!fs.existsSync(full)) throw new Error('Backup not found');
    return full;
}

function deleteBackup(filename) {
    const full = safeName(filename);
    if (!fs.existsSync(full)) throw new Error('Backup not found');
    fs.unlinkSync(full);
    return { deleted: true };
}

// Everything createBackup() puts into an archive, and nothing else.
const ARCHIVE_FILES = new Set(['db.dump', 'oltlist.json', 'devicelist.json', 'meta.json']);

// Looks at the archive's table of contents before anything is extracted. Only
// plain files with the names above are accepted, which rules out absolute
// paths, "../" and links.
async function validateArchive(archivePath) {
    const list = async (flags) => {
        try {
            const { stdout } = await execFileP('tar', [flags, path.basename(archivePath)],
                { cwd: path.dirname(archivePath), maxBuffer: 1024 * 1024 });
            return stdout.split(/\r?\n/).filter(Boolean);
        } catch {
            throw new Error('This file is not a readable .tar backup archive');
        }
    };
    const names = await list('-tf');
    const details = await list('-tvf');
    const files = new Set();

    names.forEach((name, i) => {
        const type = details[i]?.[0];
        if (type === 'd' && (name === './' || name === '.')) return;
        const file = name.replace(/^\.\//, '');
        if (type !== '-' || !ARCHIVE_FILES.has(file) || files.has(file)) {
            throw new Error(`This archive was not made by this system (unexpected entry "${name.slice(0, 100)}")`);
        }
        files.add(file);
    });
    if (names.length !== details.length) throw new Error('This archive could not be checked');
    if (!files.has('db.dump')) {
        throw new Error('This archive has no db.dump -- refusing to restore (it may not be a backup made by this system)');
    }
}

function assertDeviceList(file) {
    if (!fs.existsSync(file)) return false;
    let list = null;
    try { list = JSON.parse(fs.readFileSync(file, 'utf8') || '[]'); } catch { /* reported below */ }
    if (!Array.isArray(list)) throw new Error(`${path.basename(file)} in this archive is damaged`);
    return true;
}

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

// Writes an uploaded archive to disk as it arrives (never whole in memory). It
// appears in the backup list only after it was checked.
async function receiveUpload(stream) {
    ensureDir();
    const filename = `${timestamp()}-uploaded.backup.tar`;
    const tmpPath = path.join(BACKUP_DIR, `.tmp-upload-${filename}.part`);

    let received = 0;
    const limit = new Transform({
        transform(chunk, _enc, done) {
            received += chunk.length;
            if (received > MAX_UPLOAD_BYTES) {
                const err = new Error('The file is larger than 512 MB');
                err.status = 413;
                return done(err);
            }
            done(null, chunk);
        }
    });

    try {
        await pipeline(stream, limit, fs.createWriteStream(tmpPath, { flags: 'wx' }));
        try { await validateArchive(tmpPath); }
        catch (err) { err.status = 400; throw err; }
        fs.renameSync(tmpPath, path.join(BACKUP_DIR, filename));
        return { filename };
    } finally {
        fs.rmSync(tmpPath, { force: true });
    }
}

const SCHEMA_FILE = path.join(__dirname, '../db/schema.sql');

async function runSqlFile(file) {
    const client = await pool.connect();
    let failure = null;
    try {
        await client.query(fs.readFileSync(file, 'utf8'));
    } catch (err) {
        failure = err;
        throw err;
    } finally {
        client.release(failure ?? undefined);   // a failed script may leave a transaction open
    }
}

// Empties the schema before a restore, so the result is the backup and not a
// mix. schema.sql adds what an older backup does not know yet afterwards.
const RESET_SQL = `
DO $reset$
DECLARE x record;
BEGIN
    FOR x IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user LOOP
        EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', x.tablename);
    END LOOP;
    FOR x IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
              WHERE p.pronamespace = 'public'::regnamespace AND r.rolname = current_user AND p.prokind = 'f' LOOP
        EXECUTE format('DROP FUNCTION IF EXISTS %s CASCADE', x.sig);
    END LOOP;
END
$reset$;
`;

// Replaces the database with what a plain SQL script contains. Everything runs
// in one transaction: when a statement fails, the current data stays.
async function replaceDatabase(sqlFile, workDir, safety) {
    const resetFile = path.join(workDir, 'reset.sql');
    fs.writeFileSync(resetFile, RESET_SQL);
    try {
        await execFileP('psql', [
            '--host', process.env.DB_HOST,
            '--port', String(process.env.DB_PORT),
            '--username', process.env.DB_USER,
            '--dbname', process.env.DB_NAME,
            '--no-psqlrc', '--quiet', '--set', 'ON_ERROR_STOP=1', '--output', path.join(workDir, 'psql.out'),
            '--single-transaction',
            '--file', resetFile,
            '--file', sqlFile
        ], { env: pgEnv(), maxBuffer: 1024 * 1024 * 64 });
    } catch (err) {
        throw new Error(`The restore was stopped and the database was left as it was. Safety backup: ${safety.filename}. Reason: ${String(err.stderr || err.message).trim().slice(0, 500)}`);
    }

    // An older backup lacks tables and columns added since: add them again.
    await runSqlFile(SCHEMA_FILE);
    ftthSchema.resetCache();
}

// Files of the old "nms backup" command (*.sql.gz): the database only, without
// the device lists. For the command line; the web page does not accept them.
async function restoreSqlGz(file, { actor = null } = {}) {
    ensureDir();
    const workDir = path.join(BACKUP_DIR, `.tmp-restore-${timestamp()}`);
    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
    try {
        const sqlFile = path.join(workDir, 'db.sql');
        await pipeline(fs.createReadStream(file), zlib.createGunzip(), fs.createWriteStream(sqlFile));
        const safety = await createBackup({ actor, kind: 'pre-restore-safety' });
        await replaceDatabase(sqlFile, workDir, safety);
        return { restored: true, from: path.basename(file), safetyBackup: safety.filename };
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

// Restore ALWAYS takes a fresh safety backup of current state first (spec:
// "buat backup sebelum restore"), so a bad restore is itself recoverable.
async function restoreBackup(filename, { actor = null } = {}) {
    const archivePath = safeName(filename);
    if (!fs.existsSync(archivePath)) throw new Error('Backup not found');

    await validateArchive(archivePath);

    const safety = await createBackup({ actor, kind: 'pre-restore-safety' });

    const workDir = path.join(BACKUP_DIR, `.tmp-restore-${timestamp()}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
        await execFileP('tar', ['-xf', archivePath, '-C', workDir]);

        const oltList = path.join(workDir, 'oltlist.json');
        const deviceList = path.join(workDir, 'devicelist.json');
        const hasOltList = assertDeviceList(oltList);
        const hasDeviceList = assertDeviceList(deviceList);

        const sqlFile = path.join(workDir, 'db.sql');
        await execFileP('pg_restore', ['--no-owner', '--file', sqlFile, path.join(workDir, 'db.dump')], { maxBuffer: 1024 * 1024 * 64 });
        await replaceDatabase(sqlFile, workDir, safety);

        if (hasOltList) fs.copyFileSync(oltList, OLT_LIST_PATH);
        if (hasDeviceList) fs.copyFileSync(deviceList, DEVICE_LIST_PATH);

        logger.info('BACKUP', `Restored from ${filename} (safety backup: ${safety.filename})`);
        return { restored: true, from: filename, safetyBackup: safety.filename };
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

// Scheduled backup: same setInterval(...).unref() convention dataRetention.js
// uses, rather than adding a cron dependency for one job.
const SCHEDULE_MS = Number(process.env.BACKUP_SCHEDULE_MS) || 0; // 0 = disabled by default
if (SCHEDULE_MS > 0) {
    setInterval(() => {
        createBackup({ kind: 'scheduled' }).catch(err => logger.error('BACKUP', `Scheduled backup failed: ${err.message}`));
    }, SCHEDULE_MS).unref();
    logger.info('BACKUP', `Scheduled backups enabled every ${SCHEDULE_MS}ms`);
}

module.exports = { BACKUP_DIR, createBackup, restoreSqlGz, listBackups, downloadPath, deleteBackup, restoreBackup, receiveUpload };
