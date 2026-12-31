/**
 * Agency served by the API. Every query filters by it, because route and
 * vehicle ids repeat across agencies.
 *
 * FUTURE FIX: take it from the request once the map has a city selector.
 */
export const AGENCY_ID = 'mbta';
export const AGENCY_TIMEZONE = 'America/New_York';
