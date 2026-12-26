import { config } from './config.js';
import { loadEnabledConnectors } from './connectors/connector.js';
import { keepRouteLines } from './fleet/route-lines.js';
import { createFeed, pollVehiclePositions } from './ingestion/poller.js';
import { disconnectKafka } from './ingestion/producer.js';
import { logger } from './utils/logger.js';

/** Docker kills the process 10 s after asking it to stop. */
const SHUTDOWN_TIMEOUT_MS = 8_000;

/** Without this, a restart always waits for Docker to lose its patience. */
function stopOnSignal(signal: NodeJS.Signals): void {
    process.once(signal, () => {
        logger.info({ signal }, 'Received signal, shutting down.');
        setTimeout(() => { process.exit(1); }, SHUTDOWN_TIMEOUT_MS).unref();
        // Waits for the messages already handed to the producer.
        disconnectKafka()
            .catch((err: unknown) => { logger.error({ err }, 'Kafka did not disconnect cleanly.'); })
            .finally(() => { process.exit(0); });
    });
}

async function bootstrap() {
    const connectors = await loadEnabledConnectors(config.connectorsDir);
    // Snapshot feeds save their lines as part of their own cycle.
    for (const connector of connectors) {
        if (connector.delivery === 'pipeline') void keepRouteLines(connector);
    }
    await pollVehiclePositions(connectors.map(connector => createFeed(connector)));
}

stopOnSignal('SIGTERM');
stopOnSignal('SIGINT');
bootstrap().catch((err) => {
    logger.fatal({ err }, "Fatal error during bootstrap. Exiting");
    process.exit(1);
});
