/**
 * Connects to a feed and reports what it contains, without Kafka or databases.
 *
 *   npm run feed:check -- ../connectors/metrobus-cdmx.json [--samples 3]
 *   npm run feed:check -- ../connectors/metrobus-cdmx.json --realtime f.pb --static f.zip
 *
 * --realtime and --static also take https links, such as the temporary ones
 * that Metrobús sends by email. Only realtime links are polled repeatedly.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import AdmZip from 'adm-zip';
import Papa from 'papaparse';

import { loadConnector } from '../src/connectors/connector.js';
import { createFeedUrlSource, safeError, type FeedUrlSource } from '../src/connectors/feedAccess.js';
import { reportFeed, type FeedSample, type StaticIds } from '../src/connectors/feedReport.js';
import { decodeFeedMessage } from '../src/ingestion/decoder.js';
import { requestWithRetry, wait } from '../src/utils/requestWithRetry.js';

const STATIC_TIMEOUT_MS = 120_000;
const DEFAULT_SAMPLES = '3';

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        samples: { type: 'string', default: DEFAULT_SAMPLES },
        realtime: { type: 'string' },
        static: { type: 'string' },
    },
});

async function download(url: string, timeout: number, label: string): Promise<Buffer> {
    try {
        return Buffer.from(await requestWithRetry<ArrayBuffer>({ url, timeout, responseType: 'arraybuffer' }));
    } catch (error) {
        throw safeError(`Downloading the ${label} feed`, error);
    }
}

function readIds(zip: AdmZip, file: string, column: string): Set<string> {
    const { data } = Papa.parse<Record<string, string>>(zip.readAsText(file), { header: true, skipEmptyLines: true });
    return new Set(data.map((row) => row[column] ?? ''));
}

function readStaticIds(content: Buffer): StaticIds {
    const zip = new AdmZip(content);
    return { routes: readIds(zip, 'routes.txt', 'route_id'), trips: readIds(zip, 'trips.txt', 'trip_id') };
}

/** A saved capture is judged at its own time, not today's. */
function toSample(content: Buffer, receivedAtMs?: number): FeedSample {
    const { header, entity } = decodeFeedMessage(content);
    return { entities: entity ?? [], receivedAtMs: receivedAtMs ?? Number(header?.timestamp ?? 0) * 1000 };
}

async function main(): Promise<void> {
    const [path] = positionals;
    if (!path) throw new Error('Usage: npm run feed:check -- <connector.json>');
    const connector = await loadConnector(path);
    const { timeoutSeconds, pollSeconds, maxPositionAgeSeconds } = connector.realtime;

    const samples: FeedSample[] = [];
    let staticContent: Buffer;
    const { realtime, static: staticFeed } = values;
    if (realtime && staticFeed && !realtime.startsWith('https://')) {
        samples.push(toSample(await readFile(realtime)));
        staticContent = await readFile(staticFeed);
    } else {
        const feedUrls: FeedUrlSource = realtime && staticFeed
            ? async () => ({ realtime, static: staticFeed })
            : createFeedUrlSource(connector);
        const count = Number(values.samples);
        for (let i = 0; i < count; i++) {
            if (i > 0) await wait(pollSeconds * 1000);
            samples.push(toSample(await download((await feedUrls()).realtime, timeoutSeconds * 1000, 'realtime'), Date.now()));
            console.log(`Sample ${i + 1} of ${count}: ${samples.at(-1)?.entities.length} vehicles`);
        }
        staticContent = await download((await feedUrls()).static, STATIC_TIMEOUT_MS, 'static');
    }
    console.log(`${connector.name} (${connector.id})`);
    console.dir(reportFeed(samples, readStaticIds(staticContent), maxPositionAgeSeconds), { depth: null });
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
