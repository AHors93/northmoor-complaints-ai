import { createLogger, NO_CASE } from '@northmoor/shared';
import { loadLedger } from './adapters/dataset.ts';
import { createCoreBankingServer, SERVICE_PATH } from './adapters/server.ts';
import { loadMockConfig } from './config.ts';
import { seededRandom } from './domain/behaviour.ts';

const config = loadMockConfig(process.env);
const logger = createLogger({
  service: 'mock-core-banking',
  context: { caseId: NO_CASE, traceId: 'startup' },
});
const store = await loadLedger(config.dataDir);
const server = createCoreBankingServer({
  store,
  behaviour: config.behaviour,
  random: seededRandom(config.seed),
  logger,
});
server.listen(config.port, config.host, () => {
  logger.info('mock core banking listening', {
    url: `http://${config.host}:${config.port}${SERVICE_PATH}`,
    accounts: store.size,
    ...config.behaviour,
  });
});
