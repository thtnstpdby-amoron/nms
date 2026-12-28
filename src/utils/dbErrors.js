// Is this database error about the connection or server (worth keeping the
// rows and trying again), rather than about the rows themselves?
// SQLSTATE classes: 22 invalid data, 23 constraint, 42 statement/schema.
function isTransientDbError(err) {
    return !/^(22|23|42)/.test(String(err?.code ?? ''));
}

module.exports = { isTransientDbError };
