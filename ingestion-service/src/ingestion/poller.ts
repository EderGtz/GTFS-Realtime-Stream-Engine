import type { Connector } from '../connectors/connector.js';
import { createFeedUrlSource, safeError, type FeedUrlSource } from '../connectors/feedAccess.js';
import { requestWithRetry } from '../utils/requestWithRetry.js';
import { decodeFeedMessage } from './decoder.js';
import { vehiclesWithValidTelemetries } from './validator.js';
import { wait } from '../utils/requestWithRetry.js'
import { logger } from '../utils/logger.js';
import { createHealthcheck, type Healthcheck } from '../utils/healthcheck.js';
import { createSnapshotCycle } from '../fleet/poll.js';
import { createFleetStore } from '../fleet/store.js';
import { createWaitStore } from '../fleet/wait-store.js';
import { setupKafka, publishTelemetries } from './producer.js';

const MAX_BACKOFF_MS = 5 * 60_000;
const ALERT_THRESHOLD = 5;
/** Far above any known feed; stops a broken one from filling the memory. */
const MAX_FEED_BYTES = 50 * 1024 * 1024;

/** What one polling loop needs. */
export interface Feed {
    name: string;
    intervalMs: number;
    poll: () => Promise<void>;
    healthcheck: Healthcheck;
}

export async function fetchFeedBuffer(connector: Connector, urls: FeedUrlSource): Promise<ArrayBuffer> {
    const { realtime: url } = await urls();
    const buffer = await requestWithRetry<ArrayBuffer>({
        url,
        responseType: 'arraybuffer',
        timeout: connector.realtime.timeoutSeconds * 1000,
        maxRedirects: 0,
        maxContentLength: MAX_FEED_BYTES,
    }).catch((error: unknown) => {
        throw safeError(`${connector.name} download`, error);
    });
    if (!buffer || buffer.byteLength === 0 ) { 
        throw new Error(`Received empty response from ${connector.name}`);
    }
    return buffer;
}

export function decodeFeed(buffer: ArrayBuffer) {
    const vehiclesJson = decodeFeedMessage(new Uint8Array(buffer));
    return vehiclesJson.entity ?? [];
}

export async function pollCycle(connector: Connector, urls: FeedUrlSource): Promise<void> {
    const cycleStart = Date.now();

    const buffer = await fetchFeedBuffer(connector, urls);
    const entities = decodeFeed(buffer);
    const { validTelemetries, skippedVehicles } = vehiclesWithValidTelemetries(entities);
    const { published } = await publishTelemetries(validTelemetries, connector.id);

    const durationMs = Date.now() - cycleStart;
    logger.info( 
        '%s: %d records published to Kafka, %d malformed vehicles omitted (cycle took %dms).', 
        connector.name,
        published, 
        skippedVehicles, 
        durationMs
    );

}

export function createFeed(connector: Connector, env: NodeJS.ProcessEnv = process.env): Feed {
    const urls = createFeedUrlSource(connector, env);
    const pingUrl = connector.heartbeatEnv ? env[connector.heartbeatEnv] : null;
    return {
        name: connector.name,
        intervalMs: connector.realtime.pollSeconds * 1000,
        poll: connector.delivery === 'pipeline'
            ? () => pollCycle(connector, urls)
            : createSnapshotCycle(
                connector, urls, async () => decodeFeed(await fetchFeedBuffer(connector, urls)),
                createFleetStore(), createWaitStore(),
            ),
        healthcheck: createHealthcheck(pingUrl),
    };
}

export function computeWaitMs(consecutiveFailures: number, intervalMs: number): number {
    return consecutiveFailures >= ALERT_THRESHOLD
        ? Math.min(intervalMs * 2 ** (consecutiveFailures - ALERT_THRESHOLD), MAX_BACKOFF_MS) 
        : intervalMs;
}

async function pollFeed({ name, intervalMs, poll, healthcheck }: Feed): Promise<never> {
    let consecutiveFailures = 0;

    while (true) {
        try {
            await poll();
            if (consecutiveFailures >= ALERT_THRESHOLD) {
                logger.warn(`${name} feed recovered after sustained failure.`);
            }
            consecutiveFailures = 0;
            //  dead-man's-switch ping per successful cycle — if
            // these stop arriving, Healthchecks.io alerts on its own. Never
            // awaited: a slow ping must not delay the next poll.
            healthcheck.ok();

        } catch (error) {
            consecutiveFailures++;
            logger.error(
                { err: error, feed: name, attempt: consecutiveFailures }, 
                "Failure during polling cycle."
            );
            
            if (consecutiveFailures >= ALERT_THRESHOLD) {
                logger.fatal(
                    `ALERT: ${name} feed has failed ${consecutiveFailures} consecutive times. Manual intervention may be required.`
                );
                // logger.fatal alone goes nowhere outside these logs;
                // the /fail ping raises the alert immediately instead of
                // waiting for the pings to stop.
                healthcheck.fail();
            }
        }
        await wait(computeWaitMs(consecutiveFailures, intervalMs));
    }
}

/** One loop per feed: a slow or failing feed never delays another. */
export async function pollVehiclePositions(feeds: Feed[]): Promise<void> {
    logger.info("Starting vehicles polling");
    await setupKafka(); // connects producer + ensures topic exists, once, before the loops
    await Promise.all(feeds.map(pollFeed));
}
