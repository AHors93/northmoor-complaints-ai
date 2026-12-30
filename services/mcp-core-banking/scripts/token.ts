import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { reconcileCases } from '@northmoor/rag/reconcile';
import { devPrivateKey, localSigner, mintDevToken } from './dev-tokens.ts';

/**
 * Prints a five-minute core_banking:read token for local use, such as in the MCP Inspector.
 * With no --case, it uses the first case in the generated complaints export.
 */
const { values } = parseArgs({
  options: {
    case: { type: 'string' },
    account: { type: 'string' },
    user: { type: 'string', default: 'dev-user' },
    data: { type: 'string', default: join(import.meta.dirname, '../../../data/generated') },
  },
});

let caseId = values.case;
let accountNumber = values.account;
if (caseId === undefined || accountNumber === undefined) {
  const csv = await readFile(join(values.data, 'complaints_export.csv'), 'utf8');
  const { cases } = reconcileCases(csv);
  const found = caseId === undefined ? cases[0] : cases.find((c) => c.id === caseId);
  if (!found) throw new Error(`No case ${caseId ?? ''} in ${values.data}`);
  caseId = found.id;
  accountNumber = accountNumber ?? found.accountNumber;
}

const token = await mintDevToken(localSigner(await devPrivateKey()), {
  caseId,
  accountNumber,
  userId: values.user,
});
// stderr for the context, stdout for the token alone, so it can be piped.
process.stderr.write(`Case ${caseId}, account ${accountNumber}. Valid for five minutes.\n`);
process.stdout.write(`${token}\n`);
