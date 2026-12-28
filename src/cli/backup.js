// Backups from the command line, with the same archives as the "Backup &
// Restore" page (services/backupService.js). Called by installer/bin/nms, which
// loads the environment:
//
//   node src/cli/backup.js create [kind]
//   node src/cli/backup.js list
//   node src/cli/backup.js restore <file name or path>   (also old *.sql.gz files)
const fs = require('fs');
const path = require('path');
const backup = require('../services/backupService.js');

// A file from somewhere else is checked and copied into the backup folder first.
async function resolveFile(arg) {
    if (path.basename(arg) === arg && !fs.existsSync(arg)) return arg;
    const full = path.resolve(arg);
    if (path.dirname(full) === path.resolve(backup.BACKUP_DIR)) return path.basename(full);
    return (await backup.receiveUpload(fs.createReadStream(full))).filename;
}

const commands = {
    async create(kind = 'manual') {
        const res = await backup.createBackup({ actor: 'nms command', kind });
        console.log(`Backup created (database and device lists):\n${path.join(backup.BACKUP_DIR, res.filename)}`);
    },
    async list() {
        const list = await backup.listBackups();
        if (!list.length) return console.log('No backups yet.');
        for (const b of list) console.log(`${(b.createdAt || b.mtime).slice(0, 19).replace('T', ' ')}  ${(b.sizeBytes / 1048576).toFixed(1).padStart(8)} MB  ${b.kind.padEnd(18)}  ${b.filename}`);
    },
    async restore(file) {
        if (!file) throw new Error('Name the backup to restore.');
        const options = { actor: 'nms command' };
        const res = file.endsWith('.sql.gz')
            ? await backup.restoreSqlGz(path.basename(file) === file && !fs.existsSync(file) ? path.join(backup.BACKUP_DIR, file) : file, options)
            : await backup.restoreBackup(await resolveFile(file), options);
        console.log(`Restored: ${res.from}\nThe state before the restore was saved as: ${res.safetyBackup}`);
    },
};

const [name, arg] = process.argv.slice(2);
const run = Object.hasOwn(commands, name ?? '') ? commands[name] : null;
if (!run) {
    console.error('Usage: backup.js create|list|restore <file>');
    process.exit(2);
}
run(arg).then(() => process.exit(0), (err) => {
    console.error(`Failed: ${err.message}`);
    process.exit(1);
});
