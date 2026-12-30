# @northmoor/mock-core-banking

A fake legacy core banking system: a SOAP 1.1 service with a WSDL, serving the generated customers
and their ledgers. It behaves like the real thing on a bad day, so the MCP server in front of it has
something to be resilient against.

- **Operations:** `GetCustomer`, `GetAccountSummary`, `GetTransactions` (optional `FromDate` and
  `ToDate`) and `GetFeeHistory`, each keyed by an 8-digit `AccountNumber`. The contract is
  [`wsdl/core-banking.wsdl`](wsdl/core-banking.wsdl).
- **Legacy formats:** dates are `YYYYMMDD`. Amounts are unsigned pounds with `DrCr` D (owes more) or
  C (owes less). Products, arrears statuses and transaction types are short codes. Sort codes have
  no dashes.
- **Bad behaviour,** all configurable:
  - a rate limit of 5 requests a second (a token bucket allowing bursts of 5), answered with a
    `RATE_LIMITED` fault that carries `RetryAfterMs`;
  - 2% of requests are slow, taking 2–5 s;
  - 1% fail with `SYSTEM_UNAVAILABLE`.
- **Faults** are SOAP 1.1 faults with HTTP 500. `soap:Server` faults (`RATE_LIMITED`,
  `SYSTEM_UNAVAILABLE`) may succeed on retry. `soap:Client` faults (`ACCOUNT_NOT_FOUND`,
  `INVALID_REQUEST`, `UNKNOWN_OPERATION`) won't.
- **Hardening:** a DTD in a request is refused, so XML entities are never expanded. Bodies are capped
  at 64 KB. Logs record the operation, outcome and latency, never account numbers or customer data.

## Run it locally

Generate the dataset first (`pnpm gen`). Then either:

```sh
pnpm core-banking:mock   # in this terminal, on http://127.0.0.1:8085/CoreBanking
pnpm core-banking:up     # or in docker-compose, on the same port
```

The WSDL is at `http://127.0.0.1:8085/CoreBanking?wsdl`.

| Variable                   | Default          | Meaning                               |
| -------------------------- | ---------------- | ------------------------------------- |
| `CORE_BANKING_PORT`        | `8085`           | Port                                  |
| `CORE_BANKING_HOST`        | `127.0.0.1`      | Interface to listen on                |
| `CORE_BANKING_DATA_DIR`    | `data/generated` | Dataset folder                        |
| `CORE_BANKING_RATE_LIMIT`  | `5`              | Requests a second                     |
| `CORE_BANKING_SLOW_RATE`   | `0.02`           | Share of requests that are slow       |
| `CORE_BANKING_SLOW_MIN_MS` | `2000`           | Shortest slow response                |
| `CORE_BANKING_SLOW_MAX_MS` | `5000`           | Longest slow response                 |
| `CORE_BANKING_FAULT_RATE`  | `0.01`           | Share of requests that fail at random |
| `CORE_BANKING_SEED`        | `42`             | Fixes which requests are slow or fail |

## Test

`pnpm vitest run services/mock-core-banking` from the repo root. The tests use the committed sample
dataset, a fake clock and a fake random source, so they're fast and repeatable.
