# @northmoor/mcp-core-banking

An MCP server in front of the legacy core banking SOAP service
([`mock-core-banking`](../mock-core-banking)). It gives agents four read-only tools with clean JSON
schemas, and absorbs the legacy system's rate limit, slowness and faults. See
[ADR 0008](../../docs/adr/0008-core-banking-mcp-server.md).

## Tools

Each takes `caseId` and the case's 8-digit `accountNumber`. Money is integer pence, dates are ISO.

| Tool                  | Returns                                                                |
| --------------------- | ---------------------------------------------------------------------- |
| `get_customer`        | Name, date of birth, address, email and phone                          |
| `get_account_summary` | Product, balance, arrears, arrears status, sort code and opening date  |
| `get_transactions`    | Postings, oldest first; optional `fromDate` and `toDate`; payments < 0 |
| `get_fee_history`     | Missed payment fees, oldest first                                      |

There are no write tools.

## How a call is handled

1. **Authenticate.** Every HTTP request needs `Authorization: Bearer <tool token>`: a genuine,
   unexpired `core_banking:read` token ([`packages/tool-tokens`](../../packages/tool-tokens)).
   Otherwise the server answers 401, or 403 for a token for another tool.
2. **Check the case binding.** The token names one case and that case's account. A call for any
   other case or account is refused (`TOOL_TOKEN_WRONG_CASE`, `TOOL_TOKEN_WRONG_ACCOUNT`), before
   core banking is touched.
3. **Answer from the per-case cache** if it can. Entries last five minutes, as long as a token, and are
   partitioned by case and keyed by account, so no case is ever served another's data. Concurrent
   identical calls share one legacy request.
4. **Otherwise call the legacy system,** for each attempt:
   - the circuit breaker fails fast after 5 consecutive outages or timeouts, for 10 s;
   - the pacer spaces calls at 4 a second, under the legacy limit of 5, and refuses one that would
     wait more than 15 s (`CORE_BANKING_BUSY`);
   - the call has a 6 s timeout.
     Retryable failures are retried up to 5 attempts with exponential backoff and full jitter, never
     sooner than the legacy system's `RetryAfterMs`.
5. **Translate** the SOAP response to JSON, validating it first: legacy data is untrusted.
6. **Audit** the call, whatever happened: `success`, `error` or `denied`, with the account masked to
   its last four digits and only counts of what was returned. If the audit write fails, the call
   fails: nothing is returned unaudited.

Errors reach the caller as MCP tool errors whose text starts with a stable code, such as
`CORE_BANKING_NOT_FOUND: Core banking has no such account`.

## Run it locally

```sh
pnpm gen                    # once: the generated dataset
pnpm core-banking:mock      # terminal 1: the legacy SOAP service on :8085
pnpm core-banking:mcp       # terminal 2: this server on http://127.0.0.1:8086/mcp
pnpm core-banking:token     # prints a 5-minute token for the first case, and its account
```

The first `core-banking:token` creates a local signing key in `.local/` (gitignored); restart the
MCP server after that so it picks up the public key. Pass `--case NML-00042` for another case.
Audit events go to `.local/audit/mcp-core-banking.jsonl`.

**MCP Inspector.** Run `npx @modelcontextprotocol/inspector@2.20.0`, choose Streamable HTTP, enter
`http://127.0.0.1:8086/mcp`, and add an `Authorization` header of `Bearer <token>`. Or from the
command line:

```sh
npx @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:8086/mcp \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

| Variable                     | Default                               |
| ---------------------------- | ------------------------------------- |
| `MCP_PORT`                   | `8086`                                |
| `MCP_HOST`                   | `127.0.0.1`                           |
| `CORE_BANKING_URL`           | `http://127.0.0.1:8085/CoreBanking`   |
| `TOOL_TOKEN_ISSUER`          | `northmoor-api`                       |
| `TOOL_TOKEN_AUDIENCE`        | `northmoor-tools`                     |
| `TOOL_TOKEN_PUBLIC_KEY_FILE` | `.local/tool-token-dev.pub.pem`       |
| `TOOL_TOKEN_KEY_ID`          | `local-dev`                           |
| `AUDIT_LOG_FILE`             | `.local/audit/mcp-core-banking.jsonl` |

The resilience settings are in [`src/config.ts`](src/config.ts) (`RESILIENCE`).

## Test

- **Unit:** `pnpm vitest run services/mcp-core-banking`. Includes a contract test that sends every
  sample account through the real mock's XML and checks the JSON matches the generator's data.
- **Integration:** `pnpm test:integration` (needs `pnpm db:up` for the shared setup). Runs the mock and
  this server in-process, calls every tool, checks the case binding is enforced and audited, and runs
  20 s of load at 20 requests a second, at the legacy behaviour and at ten times its fault rate.
- **Load test:** `pnpm core-banking:load` runs 60 s at 20 requests a second against in-process
  services and prints a report; `--fault-rate`, `--slow-rate`, `--seconds` and `--seed` change it.

The load test opens a new case every 1.5 s, keeps each active for 10 s, and spreads requests across
the active cases. A legacy system allowing 5 requests a second can serve about one new case a second
(four tools each), so 20 requests a second only works because most calls repeat. A last run:

| Run                        | Requests | Errors | p50  | p95    | p99    | Cache hits | Legacy faults retried |
| -------------------------- | -------- | ------ | ---- | ------ | ------ | ---------- | --------------------- |
| Spec behaviour (1% faults) | 1,200    | 0      | 4 ms | 263 ms | 662 ms | 87%        | 2                     |
| 10% faults, 5% slow        | 1,200    | 0      | 4 ms | 309 ms | 2.1 s  | 87%        | 15                    |
