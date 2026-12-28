// Strict CSV reading for FTTH imports (phase 2B-3c). Pure: no database, no
// files, no network. Writing (and the formula guard) is in csv.js.
//
// A file that cannot be read without guessing is refused with the line
// number, never repaired:
//  * UTF-8 only (with or without BOM);
//  * comma or semicolon separated (Excel writes semicolons on computers with
//    a decimal comma, e.g. Indonesian settings); decided from the header line;
//  * CRLF, LF or CR line ends; quoted cells may contain separators, quotes
//    ("") and line breaks;
//  * an unclosed quote, or text before/after a quoted part, is an error.
'use strict';

class CsvError extends Error {
    constructor(message, line = null) { super(message); this.line = line; }
}

function decodeUtf8(buffer) {
    if (!buffer || !buffer.length) throw new CsvError('The file is empty.');
    const [a, b] = buffer;
    if ((a === 0xff && b === 0xfe) || (a === 0xfe && b === 0xff)) {
        throw new CsvError('The file is UTF-16. Save it as “CSV UTF-8” and try again.');
    }
    if (a === 0x50 && b === 0x4b) throw new CsvError('This is an Excel workbook or ZIP file, not a CSV file. Save the sheet as “CSV UTF-8” and try again.');
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
    catch { throw new CsvError('The file is not UTF-8 text. Save it as “CSV UTF-8” and try again.'); }
    if (text.includes('\0')) throw new CsvError('The file contains binary data. Save it as “CSV UTF-8” and try again.');
    return text;
}

// Separator of the header line, ignoring quoted parts.
function detectSeparator(text) {
    let quoted = false;
    let commas = 0;
    let semicolons = 0;
    for (const ch of text) {
        if (ch === '"') quoted = !quoted;
        else if (quoted) continue;
        else if (ch === '\n' || ch === '\r') { if (commas || semicolons) break; }
        else if (ch === ',') commas++;
        else if (ch === ';') semicolons++;
    }
    return semicolons > commas ? ';' : ',';
}

// -> { separator, records: [{ line, cells }] }; line = line in the file where
// the record starts (1 = first line). Completely empty records are left out.
function readCsv(text, { maxRecords = Infinity } = {}) {
    const separator = detectSeparator(text);
    const records = [];
    let line = 1;
    let startLine = 1;
    let cells = [];
    let cur = '';
    let state = 'start';            // start | plain | quoted | closed
    let quoteLine = 0;
    const endCell = () => { cells.push(cur); cur = ''; state = 'start'; };
    const endRecord = () => {
        endCell();
        if (cells.some(c => c.trim() !== '')) {
            if (records.length >= maxRecords) throw new CsvError('too many records', startLine);
            records.push({ line: startLine, cells });
        }
        cells = [];
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (state === 'quoted') {
            if (ch === '"') {
                if (text[i + 1] === '"') { cur += '"'; i++; } else state = 'closed';
            } else {
                if (ch === '\n' || (ch === '\r' && text[i + 1] !== '\n')) line++;
                cur += ch;
            }
            continue;
        }
        if (ch === separator) { endCell(); continue; }
        if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            endRecord();
            line++;
            startLine = line;
            continue;
        }
        if (state === 'closed') throw new CsvError('There is text after a closing quote (").', line);
        if (ch === '"') {
            if (state === 'plain') throw new CsvError('A quote (") inside a value must be written twice, and the whole value put in quotes.', line);
            state = 'quoted';
            quoteLine = line;
            continue;
        }
        state = 'plain';
        cur += ch;
    }
    if (state === 'quoted') throw new CsvError('A quote (") is opened but never closed.', quoteLine);
    if (cur !== '' || cells.length || state === 'closed') endRecord();
    return { separator, records };
}

module.exports = { CsvError, decodeUtf8, detectSeparator, readCsv };
