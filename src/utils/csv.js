// CSV writing for FTTH exports (RFC 4180 + spreadsheet safety).
//
//  * UTF-8 with a byte-order mark, so Excel opens names with accents or
//    non-Latin letters correctly;
//  * comma separator, CRLF line ends, every text cell that needs it quoted;
//  * CSV/formula injection: a TEXT cell that starts with = + - @ or a tab /
//    carriage return would be run as a formula by Excel, LibreOffice or
//    Google Sheets. Such cells get a leading apostrophe ('), which those
//    programs show as plain text. Numbers are written as numbers (a negative
//    latitude stays -7.25), because they cannot carry a formula. A text that
//    itself starts with '= (or ''=, ...) gets one more apostrophe, so that
//    unguard() gives back exactly what was exported.
'use strict';

const BOM = '﻿';
const RISKY_START = /^'*[=+\-@\t\r]/;

function cell(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
    let s = String(value);
    if (RISKY_START.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

// columns: [{ key, header }]; rows: plain objects.
function toCsv(columns, rows) {
    const lines = [columns.map(c => cell(c.header)).join(',')];
    for (const row of rows) lines.push(columns.map(c => cell(row[c.key])).join(','));
    return `${BOM}${lines.join('\r\n')}\r\n`;
}

// The same file in pieces of `chunkRows` rows, for streaming to a response.
function* csvChunks(columns, rows, chunkRows = 500) {
    yield `${BOM}${columns.map(c => cell(c.header)).join(',')}\r\n`;
    for (let i = 0; i < rows.length; i += chunkRows) {
        yield rows.slice(i, i + chunkRows).map(row => `${columns.map(c => cell(row[c.key])).join(',')}\r\n`).join('');
    }
}

// Minimal RFC 4180 reader, used by the tests to prove the round trip.
// Returns an array of string arrays (BOM removed).
function parseCsv(text) {
    const src = text.startsWith(BOM) ? text.slice(1) : text;
    const rows = [];
    let row = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quoted) {
            if (ch === '"' && src[i + 1] === '"') { cur += '"'; i++; }
            else if (ch === '"') quoted = false;
            else cur += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\r' && src[i + 1] === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; i++; }
        else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
}

// Reverses the injection guard for a value read back from a CSV cell.
function unguard(s) {
    return typeof s === 'string' && s.startsWith("'") && RISKY_START.test(s.slice(1)) ? s.slice(1) : s;
}

module.exports = { BOM, cell, toCsv, csvChunks, parseCsv, unguard };
