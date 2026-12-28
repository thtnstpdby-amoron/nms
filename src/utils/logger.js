// One line per event: "<ISO time> <LEVEL> [scope] message".
function line(level, scope, message) {
    return `${new Date().toISOString()} ${level.padEnd(5)} [${scope}] ${message}`;
}

function info(scope, message) {
    console.log(line('INFO', scope, message));
}

function warn(scope, message) {
    console.warn(line('WARN', scope, message));
}

function error(scope, message, detail) {
    if (detail !== undefined) {
        console.error(line('ERROR', scope, message), detail);
    } else {
        console.error(line('ERROR', scope, message));
    }
}

module.exports = { info, warn, error };
