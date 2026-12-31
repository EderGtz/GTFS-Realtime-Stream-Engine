import { localTime } from './fleet/service-day.js';

/**
 * What is normal at this hour, from notebook 07: the same hour of the day, on
 * weekdays or on weekends, over the last eight weeks.
 */
export const LOOKBACK_DAYS = 56;
/** With fewer hours to compare with, nothing is said. */
export const MIN_HOURS = 6;
/** Less than a minute is no news, however rare. */
const MIN_EXTRA_SECONDS = 60;
const HALF_HOUR_MS = 30 * 60_000;

export interface ComparedHour {
    hour: number;
    isWeekend: boolean;
}

/** The middle and the 90th percentile of the hours compared with. */
export interface Usual {
    seconds: number;
    highSeconds: number;
}

/** The clock hour that holds most of the last 60 minutes. */
export function comparedHour(timezone: string, nowMs: number): ComparedHour {
    const { date, hour } = localTime(timezone, nowMs - HALF_HOUR_MS);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return { hour, isWeekend: weekday === 0 || weekday === 6 };
}

/** Worse than 9 of every 10 hours like this one, by enough to notice. */
export function isWorse(seconds: number, usual: Usual): boolean {
    return seconds > usual.highSeconds && seconds - usual.seconds >= MIN_EXTRA_SECONDS;
}
