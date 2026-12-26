import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** Feed URLs are fixed and public. */
export interface NoAuth {
    type: 'none';
}

/** Credentials are posted to `url`, which answers with short-lived feed URLs. */
export interface TokenExchangeAuth {
    type: 'token-exchange';
    url: string;
    userEnv: string;
    passwordEnv: string;
    /** Field names of the request and the answer, which differ per vendor. */
    userField: string;
    passwordField: string;
    realtimeUrlField: string;
    staticUrlField: string;
    validSeconds: number;
}

/** One transit feed, as described by a file in connectors/. */
export interface Connector {
    id: string;
    name: string;
    /** Only enabled feeds are polled; the rest can still be checked by hand. */
    enabled: boolean;
    /**
     * pipeline: every position goes through Kafka and the metrics.
     * snapshot: only the latest state is kept, for feeds that cannot be matched
     * to a timetable or whose terms do not allow keeping their data.
     */
    delivery: 'pipeline' | 'snapshot';
    /** Shown next to the data when the provider has to be credited. */
    attribution: string | null;
    timezone: string;
    realtime: {
        /** Null when the URL comes from the token exchange. */
        vehiclePositionsUrl: string | null;
        pollSeconds: number;
        timeoutSeconds: number;
        maxPositionAgeSeconds: number;
    };
    static: {
        url: string | null;
        /** Its holiday timetables are added without removing the regular one. */
        addedServiceReplaces: boolean;
    };
    auth: NoAuth | TokenExchangeAuth;
    /** How the live map opens. Required for snapshot feeds, which have a page. */
    map: { city: string; center: [number, number]; zoom: number } | null;
    /** Variable with the ping URL of this feed's dead-man's switch, if any. */
    heartbeatEnv: string | null;
}

type Fields = Record<string, unknown>;

function section(parent: Fields, key: string): Fields {
    const value = parent[key];
    if (typeof value !== 'object' || value === null) throw new Error(`Connector: "${key}" must be an object`);
    return value as Fields;
}

function text(fields: Fields, key: string): string {
    const value = fields[key];
    if (typeof value !== 'string' || value === '') throw new Error(`Connector: "${key}" must be a text`);
    return value;
}

function positive(fields: Fields, key: string): number {
    const value = fields[key];
    if (typeof value !== 'number' || !(value > 0)) throw new Error(`Connector: "${key}" must be a positive number`);
    return value;
}

function flag(fields: Fields, key: string): boolean {
    const value = fields[key];
    if (typeof value !== 'boolean') throw new Error(`Connector: "${key}" must be true or false`);
    return value;
}

function optionalText(fields: Fields, key: string): string | null {
    return fields[key] === undefined || fields[key] === null ? null : text(fields, key);
}

function parseDelivery(fields: Fields): Connector['delivery'] {
    const delivery = text(fields, 'delivery');
    if (delivery !== 'pipeline' && delivery !== 'snapshot') {
        throw new Error(`Connector: unknown delivery "${delivery}"`);
    }
    return delivery;
}

function parseMap(root: Fields, delivery: Connector['delivery']): Connector['map'] {
    if (delivery === 'pipeline' && root['map'] === undefined) return null;
    const map = section(root, 'map');
    const center = map['center'];
    if (!Array.isArray(center) || center.length !== 2 || !center.every(Number.isFinite)) {
        throw new Error('Connector: "center" must be [latitude, longitude]');
    }
    return { city: text(map, 'city'), center: [center[0], center[1]], zoom: positive(map, 'zoom') };
}

export function requireHttps(url: string, label: string): string {
    if (!URL.canParse(url) || new URL(url).protocol !== 'https:') {
        throw new Error(`Connector: ${label} must be an https URL`);
    }
    return url;
}

function httpsUrl(fields: Fields, key: string): string {
    return requireHttps(text(fields, key), `"${key}"`);
}

function parseTimezone(fields: Fields): string {
    const timezone = text(fields, 'timezone');
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
        throw new Error(`Connector: unknown time zone "${timezone}"`);
    }
    return timezone;
}

function parseAuth(fields: Fields): Connector['auth'] {
    const type = text(fields, 'type');
    if (type === 'none') return { type };
    if (type !== 'token-exchange') throw new Error(`Connector: unknown auth type "${type}"`);
    return {
        type,
        url: httpsUrl(fields, 'url'),
        userEnv: text(fields, 'userEnv'),
        passwordEnv: text(fields, 'passwordEnv'),
        userField: text(fields, 'userField'),
        passwordField: text(fields, 'passwordField'),
        realtimeUrlField: text(fields, 'realtimeUrlField'),
        staticUrlField: text(fields, 'staticUrlField'),
        validSeconds: positive(fields, 'validSeconds'),
    };
}

export function parseConnector(raw: unknown): Connector {
    const root = section({ connector: raw }, 'connector');
    const realtime = section(root, 'realtime');
    const auth = parseAuth(section(root, 'auth'));
    const optionalUrl = (fields: Fields, key: string): string | null => {
        // Only a token exchange can supply the URLs later.
        return fields[key] === null && auth.type !== 'none' ? null : httpsUrl(fields, key);
    };
    const staticFeed = section(root, 'static');
    const delivery = parseDelivery(root);
    return {
        id: text(root, 'id'),
        name: text(root, 'name'),
        enabled: flag(root, 'enabled'),
        delivery,
        attribution: optionalText(root, 'attribution'),
        timezone: parseTimezone(root),
        realtime: {
            vehiclePositionsUrl: optionalUrl(realtime, 'vehiclePositionsUrl'),
            pollSeconds: positive(realtime, 'pollSeconds'),
            timeoutSeconds: positive(realtime, 'timeoutSeconds'),
            maxPositionAgeSeconds: positive(realtime, 'maxPositionAgeSeconds'),
        },
        static: {
            url: optionalUrl(staticFeed, 'url'),
            addedServiceReplaces: staticFeed['addedServiceReplaces'] === undefined ? false : flag(staticFeed, 'addedServiceReplaces'),
        },
        auth,
        map: parseMap(root, delivery),
        heartbeatEnv: optionalText(root, 'heartbeatEnv'),
    };
}

export async function loadConnector(path: string): Promise<Connector> {
    return parseConnector(JSON.parse(await readFile(path, 'utf8')));
}

/** Reads every file, so a mistake in a disabled one is found before enabling it. */
export async function loadEnabledConnectors(directory: string): Promise<Connector[]> {
    const files = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
    const connectors = await Promise.all(files.map(async name => {
        const connector = await loadConnector(join(directory, name));
        // The analytics engine finds its connector by file name.
        if (connector.id !== basename(name, '.json')) {
            throw new Error(`Connector: ${name} declares the id "${connector.id}"`);
        }
        return connector;
    }));
    const enabled = connectors.filter(connector => connector.enabled);
    if (enabled.length === 0) throw new Error(`No enabled connector in ${directory}`);
    return enabled;
}
