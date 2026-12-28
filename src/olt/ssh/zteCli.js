const MAX_SLOT = 30;
// Upper bound for a port number, not the size of a card: that varies per line
// card and is read from the OLT ("show card") before an ONU is registered.
// Also used by vendors/zte300.js.
const MAX_PON = 32;
const MAX_ONU_ID = 255;
const MAX_VLAN = 4094;

function intInRange(value, min, max, label) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`Invalid ${label}: ${value}`);
    }
    return n;
}

// rack is always 1 on a C300.
function oltIfName(slot, pon) {
    return `gpon-olt_1/${intInRange(slot, 1, MAX_SLOT, 'slot')}/${intInRange(pon, 1, MAX_PON, 'pon')}`;
}

function onuIfName(slot, pon, onuId) {
    return `gpon-onu_1/${intInRange(slot, 1, MAX_SLOT, 'slot')}/${intInRange(pon, 1, MAX_PON, 'pon')}:${intInRange(onuId, 1, MAX_ONU_ID, 'onu id')}`;
}

// Same ifIndex scheme as the SNMP profile (vendors/zte300.js): the NMS ONU index
// is "<285278208 + slot*256 + pon>.<onuId>".
function onuIndexOf(slot, pon, onuId) {
    return `${285278208 + intInRange(slot, 1, MAX_SLOT, 'slot') * 256 + intInRange(pon, 1, MAX_PON, 'pon')}.${intInRange(onuId, 1, MAX_ONU_ID, 'onu id')}`;
}

function parseOnuIndex(index) {
    const parts = String(index).split('.');
    const ifIdx = Number(parts[0]);
    const onuId = Number(parts[1]);
    const n = ifIdx - 285278208;
    const slot = Math.floor(n / 256);
    const pon = n % 256;

    if (!Number.isInteger(ifIdx) || !Number.isInteger(onuId) || n < 1 || slot < 1 || slot > MAX_SLOT || pon < 1 || pon > MAX_PON) {
        throw new Error(`Invalid ONU index: ${index}`);
    }
    return { slot, pon, onuId };
}

// ---------------------------------------------------------------- commands

const commands = {
    disablePaging: () => 'terminal length 0',
    version: () => 'show version-running',
    cards: () => 'show card',
    clock: () => 'show clock',

    uncfg: (slot, pon) => (slot && pon)
        ? `show gpon onu uncfg ${oltIfName(slot, pon)}`
        : 'show gpon onu uncfg',

    onuState: (slot, pon) => `show gpon onu state ${oltIfName(slot, pon)}`,

    // The PON interface block lists `onu <id> type <T> sn <S>` for every ONU on the port. VERIFY on real output.
    oltInterfaceConfig: (slot, pon) => `show running-config interface ${oltIfName(slot, pon)}`,

    // An ONU's config comes from two places on this firmware (confirmed on a
    // real C300 V2.1.0): `show onu running config` only prints the pon-onu-mng
    // block, the interface block (name/tcont/gemport/service-port) comes from
    // `show running-config interface`. Each list is tried in order until one
    // is accepted; the accepted one is cached per session.
    onuMngConfigVariants: (slot, pon, onuId) => {
        const ifName = onuIfName(slot, pon, onuId);
        return [`show onu running config ${ifName}`];
    },

    onuInterfaceConfigVariants: (slot, pon, onuId) => {
        const ifName = onuIfName(slot, pon, onuId);
        return [
            `show running-config interface ${ifName}`,
            `show running-config-interface ${ifName.replace('gpon-onu_', 'gpon_onu-')}`
        ];
    },
    vlanSummary: () => 'show vlan summary',
    tcontProfiles: () => 'show gpon profile tcont',
    trafficProfiles: () => 'show gpon profile traffic',
    vlanProfiles: () => 'show gpon onu profile vlan',
    onuTypes: () => 'show onu-type gpon',

    // UNVALIDATED — NOT confirmed against a real C300 V2.1.0. The spec itself warns this data may simply not be reachable this
    // way at all ("jangan mengasumsikan semua informasi LAN bisa diambil
    // dari SNMP OLT ... gunakan OMCI/TR-069/sumber lain hanya jika benar-
    // benar tersedia"). This system implements neither OMCI nor TR-069, so
    // this candidate CLI read is the only thing attempted; if the OLT
    // rejects it or the output doesn't match the expected shape, callers
    // must report "not supported here" rather than show anything.
    lanPortStateCandidate: (slot, pon, onuId) => `show gpon onu port state ${onuIfName(slot, pon, onuId)}`,

    // ONU reboot, in the ONU management context (from config mode):
    //   ZXAN(config)#pon-onu-mng gpon-onu_1/2/5:14
    //   ZXAN(gpon-onu-mng 1/2/5:14)#reboot
    //   <confirmation question>  -> "yes", sent only once the question is seen
    // The former `interface gpon-onu_... / reset` candidate is rejected by the
    // C300 V2.1.0 ("%Error 20200: Invalid input detected") and must not be used.
    // Executed by onuReboot.js (interactive), never as a plain step list.
    rebootOnu: (slot, pon, onuId) => {
        const ifName = onuIfName(slot, pon, onuId);
        assertOnuIfName(ifName);
        return {
            enterConfig: 'configure terminal',
            enterContext: `pon-onu-mng ${ifName}`,
            reboot: 'reboot',
            confirm: 'yes',
            ifName
        };
    }
};

// Strict shape of an ONU interface name: gpon-onu_1/<slot>/<pon>:<onuId>.
// Interface names are always built from validated numbers (onuIfName), this is
// a second check right before anything is written to the CLI.
const ONU_IF_RE = /^gpon-onu_1\/([1-9]\d?)\/([1-9]\d?):([1-9]\d{0,2})$/;

function isValidOnuIfName(ifName) {
    const m = ONU_IF_RE.exec(String(ifName ?? ''));
    if (!m) return false;
    const [slot, pon, onuId] = m.slice(1).map(Number);
    return slot <= MAX_SLOT && pon <= MAX_PON && onuId <= MAX_ONU_ID;
}

function assertOnuIfName(ifName) {
    if (!isValidOnuIfName(ifName)) throw new Error(`Invalid ONU interface: ${ifName}`);
}

// ------------------------------------------------- reboot confirmation prompt

// Recognises the OLT's "are you sure" question after `reboot`, without relying
// on one exact sentence. A question is answered only when ALL of these hold:
//   - it is the last line of the output (the OLT is waiting for input),
//   - it offers a yes/no choice: (y/n) [y/n] (yes/no) [yes/no] (n/y) ...
//   - it talks about rebooting/restarting, or is a plain "are you sure /
//     confirm / continue / proceed" question (the only command just sent is
//     `reboot`, so that question can only be about it),
//   - it does not mention anything wider than one ONU (system, OLT, card,
//     slot, shelf, all ...) or a different action (save, write, erase,
//     delete, format, ...). Such a prompt is never answered.
// Anything else is not answered by the caller.
const CHOICE_RE = /[(\[]\s*(y(?:es)?)\s*\/\s*(n(?:o)?)\s*[)\]]|[(\[]\s*(n(?:o)?)\s*\/\s*(y(?:es)?)\s*[)\]]/i;
const REBOOT_WORD_RE = /\b(re-?boot|restart)/i;
const GENERIC_CONFIRM_RE = /\b(are you sure|sure\b|confirm|continue|proceed)/i;
const UNSAFE_SCOPE_RE = /\b(system|olt|card|board|slot|shelf|rack|chassis|all|every|save|write|erase|delete|remove|format|default|factory|restore)\b/i;

function lastNonEmptyLine(text) {
    const lines = String(text ?? '').replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, ''));
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return lines[i];
    return '';
}

// Returns null when the last line is not a yes/no question at all, otherwise
// { recognised, line, answer | reason }.
function detectRebootConfirmation(text) {
    const line = lastNonEmptyLine(text).trim();
    if (!line || promptOf(line)) return null;

    const choice = CHOICE_RE.exec(line);
    if (!choice) return null;
    // Nothing may follow the choice except ":" / "?" or a "[default]" marker.
    if (!/[)\]]\s*[:?]?\s*$/.test(line)) return null;

    const question = line.slice(0, choice.index);
    if (UNSAFE_SCOPE_RE.test(question)) {
        return { recognised: false, line, reason: 'The question mentions more than this ONU, or a different action' };
    }
    if (!REBOOT_WORD_RE.test(question) && !GENERIC_CONFIRM_RE.test(question)) {
        return { recognised: false, line, reason: 'The question is not recognisable as a reboot confirmation' };
    }
    return { recognised: true, line, answer: 'yes' };
}

// Any question-like last line (recognised or not): stop waiting for a CLI
// prompt and let the caller decide, instead of running into a timeout.
function looksLikeQuestion(text) {
    const line = lastNonEmptyLine(text).trim();
    if (!line || promptOf(line)) return false;
    return CHOICE_RE.test(line) || /\?\s*:?\s*$/.test(line) || /\b(y\/n|yes\/no)\b/i.test(line);
}

// ------------------------------------------------------------ read-only guard

// Phase 1 only reads. The session refuses anything else unless the caller
// explicitly opts in (used later by the configuration module).
const READ_ONLY = /^(show|terminal length|enable$)/i;

function isReadOnly(command) {
    return READ_ONLY.test(String(command).trim());
}

// Command text is built by the backend, but anything interpolated must not be
// able to smuggle a second command in.
function assertSingleLine(command) {
    if (/[\r\n\u0000]/.test(command)) {
        throw new Error('Command must be a single line');
    }
}

// ---------------------------------------------------------------- prompts

// ZXAN#  ZXAN>  ZXAN(config)#  ZXAN(config-if)#  ZXAN(gpon-onu-mng 1/8/2:50)#
const PROMPT_RE = /^[A-Za-z0-9_.\-]+(\([^)\r\n]*\))?[#>]\s?$/;

function promptOf(lastLine) {
    const line = String(lastLine || '').replace(/\s+$/, '');
    return PROMPT_RE.test(line) ? line : null;
}

function isUserMode(prompt) {
    return /^[^(]*>$/.test(prompt || '');
}

// --------------------------------------------------------- output handling

// "%Error 20200: Invalid input detected ..." => failure
// "%Code 62310-GPONSRV : No related information to show." => empty result
const ERROR_RE = /^%Error\s+(\d+)\s*:?\s*(.*)$/m;
const CODE_RE = /^%Code\s+(\d+)[^\n:]*:?\s*(.*)$/m;
const EMPTY_CODES = new Set(['62310']);
const INVALID_INPUT_CODES = new Set(['20200', '20204']);   // invalid / ambiguous command

function classify(output) {
    const err = ERROR_RE.exec(output);
    if (err) {
        return { kind: 'error', code: err[1], message: err[2].trim(), invalidCommand: INVALID_INPUT_CODES.has(err[1]) };
    }

    const code = CODE_RE.exec(output);
    if (code) {
        if (EMPTY_CODES.has(code[1])) {
            return { kind: 'empty', code: code[1], message: code[2].trim() };
        }
        // Unknown %Code: treat as failure until it has been seen and allow-listed.
        return { kind: 'error', code: code[1], message: code[2].trim(), invalidCommand: false };
    }

    return { kind: 'ok' };
}

// ----------------------------------------------------------------- parsers

// "show gpon onu uncfg" rows look like (VERIFY on real output):
//   OnuIndex           Sn            State
//   gpon-onu_1/2/1:1   ZTEGC1234567  unknown
function parseUncfg(output) {
    const rows = [];

    for (const line of String(output).split(/\r?\n/)) {
        const m = /(?:gpon-onu_|(?<![\w\/:]))1\/(\d+)\/(\d+):(\d+)\s+(\S+)(?:\s+(\S+))?/i.exec(line);
        if (!m) continue;

        rows.push({
            slot: Number(m[1]),
            pon: Number(m[2]),
            tempId: Number(m[3]),
            serial: m[4].replace(/^1,/, ''),
            state: m[5] ?? null
        });
    }

    return rows;
}

// "show card" rows (format taken from public ZTE examples):
//   Rack Shelf Slot CfgType RealType Port HardVer SoftVer Status
//   1    1     1    GTGO    GTGOG    8    V1.0.0  V2.1.0  INSERVICE
function parseCards(output) {
    const cards = [];

    // Real rows (V2.1.0): the SoftVer column is blank on some cards:
    //   1 1 2  GTGH GTGHG 16 V1.0.0 V2.1.0 INSERVICE
    //   1 1 0  PRWH PRWH  0  V1.0.0        INSERVICE
    const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(V\S+)(?:\s+(V\S+))?\s+([A-Za-z][\w-]*)\s*$/;

    for (const line of String(output).split(/\r?\n/)) {
        const m = ROW.exec(line);
        if (!m) continue;

        const cfgType = m[4];
        const realType = m[5];

        cards.push({
            slot: Number(m[3]),
            cfgType,
            realType,
            ports: Number(m[6]),
            hardVer: m[7],
            softVer: m[8] ?? null,
            status: m[9],
            // GPON line cards start with "GT" (GTGH on the reference OLT).
            isPon: /^GT/i.test(cfgType) || /^GT/i.test(realType)
        });
    }

    return cards;
}

// "show gpon onu state gpon-olt_1/2/15" (real output):
//   OnuIndex   Admin State  OMCC State  Phase State  Channel
//   1/2/15:1    enable       enable      working      1(GPON)
//   ONU Number: 2/3
// Gives every configured ONU id on the port, which is what registration needs
// to pick a free id.
function parseOnuState(output) {
    const rows = [];

    for (const line of String(output).split(/\r?\n/)) {
        const m = /^\s*1\/(\d+)\/(\d+):(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/.exec(line);
        if (!m) continue;

        rows.push({
            slot: Number(m[1]),
            pon: Number(m[2]),
            onuId: Number(m[3]),
            admin: m[4],
            omcc: m[5],
            phase: m[6],
            channel: m[7]
        });
    }

    return rows;
}

// Lowest free GPON ONU id (1..max) on a port.
function nextFreeOnuId(usedIds, max = 128) {
    const used = new Set(usedIds);
    for (let id = 1; id <= max; id++) {
        if (!used.has(id)) return id;
    }
    return null;
}

// Finds `onu <id> type <T> sn <S>` for one ONU in the PON interface config.
function parseOnuIdentity(output, onuId) {
    const re = new RegExp(`^\\s*onu\\s+${Number(onuId)}\\s+type\\s+(\\S+)\\s+sn\\s+(\\S+)`, 'im');
    const m = re.exec(cli_unwrap(output));
    return m ? { onuType: m[1], serial: m[2].replace(/^1,/, '') } : null;
}

function parseVersion(output) {
    const m = /(V\d+\.\d+(?:\.\d+)*(?:[A-Za-z0-9]*)?)/.exec(String(output));
    return m ? m[1] : null;
}

// Secrets never leave the backend.
function redactSecrets(text) {
    return String(text)
        .replace(/(password\s+)(\S+)/gi, '$1********')
        .replace(/(secret\s+)(\S+)/gi, '$1********');
}

// The OLT hard-wraps long lines at 80 columns, even in the middle of a word
// ("vlan-profile PPPoE" / "255 host 1"). A line that fills the width and is
// followed by an un-indented line is re-joined.
function unwrap(output, width = 80) {
    const out = [];

    for (const line of String(output).split(/\r?\n/)) {
        const prev = out[out.length - 1];
        if (prev !== undefined && prev.length >= width && /^\S/.test(line) && !/^(!|interface\s|pon-onu-mng\s)/.test(line)) {
            out[out.length - 1] = prev + line;
        } else {
            out.push(line);
        }
    }

    return out.join('\n');
}

// UNVALIDATED parser for the UNVALIDATED lanPortStateCandidate command.
// Deliberately conservative: it only returns rows when every field it needs
// matches a strict, simple pattern, and returns null (not a guess) for
// anything that doesn't. A confident-looking wrong parse would be worse than
// an honest "couldn't read this" -- it would get displayed as real port
// status. See oltSshManager.getOnuLanPorts for how a null/empty result is
// surfaced to the UI (as "not supported here", never as "no ports found").
function parseLanPortState(output) {
    const rows = [];
    for (const line of unwrap(output).split(/\r?\n/)) {
        // Hoped-for shape: "eth 1  up    100M   full   aa:bb:cc:dd:ee:ff"
        // (speed/duplex/mac optional). Never confirmed against real output.
        const m = /^\s*(?:eth|lan)[\s_-]?(\d+)\s+(up|down)\b(?:\s+(\d+[MG]?)\b)?(?:\s+(full|half)\b)?(?:\s+([0-9a-f:]{17}))?/i.exec(line);
        if (!m) continue;
        rows.push({
            port: Number(m[1]),
            link: m[2].toLowerCase(),
            speed: m[3] ?? null,
            duplex: m[4] ? m[4].toLowerCase() : null,
            mac: m[5] ?? null
        });
    }
    return rows;
}

// Splits ONU running-config text into the three CLI contexts the NMS edits.
function parseOnuConfig(output) {
    const sections = { registration: [], onuInterface: [], ponOnuMng: [] };
    let mode = null;                     // set by explicit headers when present

    const lines = unwrap(output)
        .split(/\r?\n/)
        .map(l => l.replace(/\s+$/, ''))
        .filter(l => l.trim() !== '' && !/^\s*!/.test(l) || /^\s*!\s*$/.test(l));

    for (const raw of lines) {
        const line = raw.trim();
        if (line === '!') { mode = null; continue; }

        if (/^interface\s+gpon-olt_/i.test(line)) { mode = 'registration'; continue; }
        if (/^interface\s+gpon-onu_/i.test(line)) { mode = 'onuInterface'; continue; }
        if (/^pon-onu-mng\s+gpon-onu_/i.test(line)) { mode = 'ponOnuMng'; continue; }

        let target = mode;
        if (!target) {
            if (/^onu\s+\d+\s+type\s/i.test(line)) target = 'registration';
            else if (/^(name|description|tcont|sn-bind|vport-mode)\b/i.test(line)) target = 'onuInterface';
            else if (/^gemport\s+\d+\s+(tcont|traffic-limit|name)\b/i.test(line)) target = 'onuInterface';
            else if (/^service-port\b/i.test(line)) target = 'onuInterface';
            else target = 'ponOnuMng';
        }

        sections[target].push(redactSecrets(line));
    }

    return sections;
}

function summarizeOnuConfig(output) {
    const text = unwrap(output);
    const pick = (re) => (re.exec(text) || [])[1] ?? null;

    const reg = /onu\s+(\d+)\s+type\s+(\S+)\s+sn\s+(\S+)/i.exec(text);
    const vlans = [...text.matchAll(/service-port\s+\d+\s+vport\s+\d+\s+user-vlan\s+(\d+)\s+vlan\s+(\d+)/gi)]
        .map(m => ({ userVlan: Number(m[1]), vlan: Number(m[2]) }));

    return {
        onuId: reg ? Number(reg[1]) : null,
        onuType: reg ? reg[2] : null,
        serial: reg ? reg[3].replace(/^1,/, '') : null,
        name: pick(/^\s*name\s+(.+?)\s*$/im),
        description: pick(/^\s*description\s+(.+?)\s*$/im),
        tcontProfile: pick(/^\s*tcont\s+\d+(?:\s+name\s+\S+)?\s+profile\s+(\S+)/im),
        vlans,
        // `service HSI gemport 1 vlan 255` (newer style used on this OLT)
        services: [...text.matchAll(/^\s*service\s+(\S+)\s+gemport\s+(\d+)\s+vlan\s+(\d+)/gim)]
            .map(m => ({ name: m[1], gemport: Number(m[2]), vlan: Number(m[3]) })),
        // Username only. The password is dropped here on purpose. Two syntaxes
        // exist on this OLT:
        //   wan-ip 1 mode pppoe username X password Y ...
        //   pppoe 1 nat enable user X password Y
        pppoeUsername: pick(/wan-ip\s+\d+\s+mode\s+pppoe\s+username\s+(\S+)/i)
            ?? pick(/pppoe\s+\d+\s+nat\s+enable\s+user(?:name)?\s+(\S+)/i)
            ?? pick(/pppoe\s+\d+\s+.*?user(?:name)?\s+(\S+)/i)
    };
}

function parseVlanSummary(output) {
    const vlans = [];
    const lines = String(output).split(/\r?\n/);
    
    for (const line of lines) {
        const trimmed = line.trim();
        // The data line only contains digits, commas, and hyphens
        if (/^[0-9,\-]+$/.test(trimmed)) {
            for (const part of trimmed.split(',')) {
                // "118" or "120-130"; anything else (empty, out of range) is skipped
                const m = /^(\d+)(?:-(\d+))?$/.exec(part);
                if (!m) continue;
                const start = Number(m[1]);
                const end = Number(m[2] ?? m[1]);
                if (start < 1 || end > MAX_VLAN || end < start) continue;
                for (let i = start; i <= end; i++) vlans.push(i);
            }
        }
    }
    
    // Return a clean, sorted array of numbers: [1, 118, 120, 255, 555, 4091, 4092, 4094]
    return vlans.sort((a, b) => a - b);
}

function parseTcontProfiles(output) {
    const profiles = [];
    const lines = String(output).split(/\r?\n/);
    let current = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        const nameMatch = /^Profile\s+name\s*:\s*(\S+)/i.exec(line);

        if (nameMatch) {
            current = { name: nameMatch[1] };
            profiles.push(current);
            continue;
        }

        // Match the data row that starts with the Type digit
        if (current && /^\d+/.test(line)) {
            const parts = line.split(/\s+/);
            current.type = Number(parts[0]);
            current.fbw = Number(parts[1]);
            current.abw = Number(parts[2]);
            current.mbw = Number(parts[3]);
            current = null; // Close current profile parsing
        }
    }
    
    return profiles;
}

function parseTrafficProfiles(output) {
    const profiles = [];
    const lines = String(output).split(/\r?\n/);
    let current = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        const nameMatch = /^Profile\s+name\s*:\s*(\S+)/i.exec(line);

        if (nameMatch) {
            current = { name: nameMatch[1] };
            profiles.push(current);
            continue;
        }

        // Match the data row that starts with the SIR digit
        if (current && /^\d+/.test(line)) {
            const parts = line.split(/\s+/);
            current.sir = Number(parts[0]);
            current.pir = Number(parts[1]);
            current = null; // Close current profile parsing
        }
    }
    
    return profiles;
}

function parseVlanProfiles(output) {
    const profiles = [];
    const lines = String(output).split(/\r?\n/);
    let current = null;

    for (const line of lines) {
        const nameMatch = /^Profile\s+name\s*:\s*(\S+)/i.exec(line);
        
        if (nameMatch) {
            current = { name: nameMatch[1] };
            profiles.push(current);
            continue;
        }
        
        if (current) {
            const tagMatch = /^Tag\s+mode\s*:\s*(\S+)/i.exec(line);
            if (tagMatch) current.tagMode = tagMatch[1];

            const cvlanMatch = /^CVLAN\s*:\s*(\d+)/i.exec(line);
            if (cvlanMatch) current.cvlan = Number(cvlanMatch[1]);
        }
    }
    
    return profiles;
}

function parseOnuTypes(output) {
    const types = [];
    const lines = String(output).split(/\r?\n/);
    let current = null;

    for (const line of lines) {
        const nameMatch = /^ONU\s+type\s+name\s*:\s*(\S+)/i.exec(line);
        
        if (nameMatch) {
            current = { name: nameMatch[1], description: '' };
            types.push(current);
            continue;
        }
        
        if (current) {
            const descMatch = /^Description\s*:(.*)/i.exec(line);
            if (descMatch) current.description = descMatch[1].trim();
        }
    }
    
    return types;
}

function cli_unwrap(text) { return unwrap(text); }

module.exports = {
    MAX_SLOT,
    MAX_PON,
    onuIndexOf,
    parseOnuIndex,
    oltIfName,
    onuIfName,
    isValidOnuIfName,
    assertOnuIfName,
    detectRebootConfirmation,
    looksLikeQuestion,
    lastNonEmptyLine,
    commands,
    isReadOnly,
    assertSingleLine,
    promptOf,
    isUserMode,
    classify,
    parseUncfg,
    parseCards,
    parseOnuState,
    parseOnuIdentity,
    nextFreeOnuId,
    unwrap,
    parseVersion,
    parseOnuConfig,
    summarizeOnuConfig,
    redactSecrets,
    parseLanPortState,
    parseVlanSummary,
    parseTcontProfiles,
    parseTrafficProfiles,
    parseVlanProfiles,
    parseOnuTypes
};
