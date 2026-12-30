import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { seededRandom } from '@northmoor/mock-core-banking/behaviour';
import { DEFAULT_PROFILE, runLoad } from './load.ts';
import { LEGACY_BEHAVIOUR, startStack } from './stack.ts';

/**
 * Runs the load test against an in-process mock and MCP server. Prints a JSON report and exits
 * non-zero if any call reached the caller as an error.
 */
const { values } = parseArgs({
  options: {
    seconds: { type: 'string', default: String(DEFAULT_PROFILE.durationMs / 1000) },
    rate: { type: 'string', default: String(DEFAULT_PROFILE.requestsPerSecond) },
    'fault-rate': { type: 'string', default: String(LEGACY_BEHAVIOUR.faultRate) },
    'slow-rate': { type: 'string', default: String(LEGACY_BEHAVIOUR.slowRate) },
    seed: { type: 'string', default: '42' },
    data: { type: 'string', default: join(import.meta.dirname, '../../../data/generated') },
  },
});

const seed = Number(values.seed);
const stack = await startStack({
  datasetDir: values.data,
  seed,
  behaviour: {
    ...LEGACY_BEHAVIOUR,
    faultRate: Number(values['fault-rate']),
    slowRate: Number(values['slow-rate']),
  },
});
try {
  const report = await runLoad(stack, {
    ...DEFAULT_PROFILE,
    durationMs: Number(values.seconds) * 1000,
    requestsPerSecond: Number(values.rate),
    random: seededRandom(seed + 1),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.errors === 0 ? 0 : 1;
} finally {
  await stack.close();
}
