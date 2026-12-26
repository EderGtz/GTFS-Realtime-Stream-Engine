import { config } from './config.js';
import { loadEnabledConnectors } from './connectors/connector.js';
import { createFeed, pollVehiclePositions } from './ingestion/poller.js';
import { logger } from './utils/logger.js';

async function bootstrap() {
    const connectors = await loadEnabledConnectors(config.connectorsDir);
    await pollVehiclePositions(connectors.map(connector => createFeed(connector)));
}

bootstrap().catch((err) => {
    logger.fatal({ err }, "Fatal error during bootstrap. Exiting");
    process.exit(1);
});
