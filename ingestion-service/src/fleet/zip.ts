import AdmZip from 'adm-zip';
import Papa from 'papaparse';

/** Far above any known feed; an entry over this is not decompressed. */
const MAX_FILE_BYTES = 150 * 1024 * 1024;
const NEW_LINE = 10;

export type Row = Record<string, string>;

function readFile(zip: AdmZip, file: string): Buffer {
    const entry = zip.getEntry(file);
    if (!entry) throw new Error(`The static feed has no ${file}`);
    if (entry.header.size > MAX_FILE_BYTES) throw new Error(`${file} is too large`);
    return entry.getData();
}

export function readRows(zip: AdmZip, file: string): Row[] {
    const content = readFile(zip, file).toString('utf8');
    return Papa.parse<Row>(content, { header: true, skipEmptyLines: true }).data;
}

/** For optional files. */
export function readRowsIfPresent(zip: AdmZip, file: string): Row[] {
    return zip.getEntry(file) ? readRows(zip, file) : [];
}

function splitLine(line: string): string[] {
    if (line.includes('"')) return Papa.parse<string[]>(line).data[0] ?? [];
    return line.split(',');
}

/**
 * Visits the chosen columns of a file row by row. stop_times.txt has over a
 * million rows: as objects they would take hundreds of megabytes.
 */
export function visitRows(zip: AdmZip, file: string, columns: string[], visit: (values: string[]) => void): void {
    const content = readFile(zip, file);
    let positions: number[] | null = null;
    for (let start = 0; start < content.length;) {
        const newLine = content.indexOf(NEW_LINE, start);
        const end = newLine === -1 ? content.length : newLine;
        const line = content.toString('utf8', start, end).trim();
        start = end + 1;
        if (line === '') continue;
        const cells = splitLine(line);
        if (!positions) {
            // trim() also removes the byte order mark that some feeds start with.
            const header = cells.map((name) => name.trim());
            positions = columns.map((column) => header.indexOf(column));
            const missing = columns.filter((_, index) => positions![index] === -1);
            if (missing.length > 0) throw new Error(`${file} has no ${missing.join(', ')}`);
            continue;
        }
        visit(positions.map((position) => cells[position] ?? ''));
    }
}
