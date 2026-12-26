import type AdmZip from 'adm-zip';
import { readRowsIfPresent } from './zip.js';

const DAY_COLUMNS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export interface LocalTime {
    /** YYYY-MM-DD */
    date: string;
    hour: number;
    minute: number;
}

export function localTime(timezone: string, ms: number): LocalTime {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(ms);
    const part = (type: string): string => parts.find((candidate) => candidate.type === type)?.value ?? '';
    return {
        date: `${part('year')}-${part('month')}-${part('day')}`,
        hour: Number(part('hour')),
        minute: Number(part('minute')),
    };
}

export function previousDate(date: string): string {
    return new Date(Date.parse(`${date}T12:00:00Z`) - 24 * 60 * 60_000).toISOString().slice(0, 10);
}

export interface ServiceDay {
    /** From the weekly calendar, without the ones removed for this date. */
    regular: ReadonlySet<string>;
    /** Added only for this date, like a holiday timetable. */
    added: ReadonlySet<string>;
}

export function servicesOn(zip: AdmZip, date: string): ServiceDay {
    const day = date.replaceAll('-', '');
    const column = DAY_COLUMNS[new Date(`${date}T12:00:00Z`).getUTCDay()]!;
    const regular = new Set<string>();
    const added = new Set<string>();
    for (const row of readRowsIfPresent(zip, 'calendar.txt')) {
        const isInRange = (row['start_date'] ?? '') <= day && day <= (row['end_date'] ?? '');
        if (row[column] === '1' && isInRange) regular.add(row['service_id'] ?? '');
    }
    for (const row of readRowsIfPresent(zip, 'calendar_dates.txt')) {
        if (row['date'] !== day) continue;
        if (row['exception_type'] === '1') added.add(row['service_id'] ?? '');
        if (row['exception_type'] === '2') regular.delete(row['service_id'] ?? '');
    }
    return { regular, added };
}

export function activeServices(zip: AdmZip, date: string): ReadonlySet<string> {
    const { regular, added } = servicesOn(zip, date);
    return new Set([...regular, ...added]);
}
