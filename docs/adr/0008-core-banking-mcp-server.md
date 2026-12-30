# ADR 0008: The core banking MCP server

**Context.** Agents need a customer's account data from a legacy SOAP system that allows about 5
requests a second, is sometimes slow and sometimes fails. A tool call must only ever read the account
of the case it was authorised for, and every call must be audited.

**Decision.**

- **SOAP by hand.** The WSDL is written by hand, and both sides build and parse envelopes with
  fast-xml-parser. Values stay strings, DTDs are refused (SOAP 1.1 forbids them, and fast-xml-parser
  would otherwise expand simple entities), and responses are validated with zod before translation.
- **The account is in the token.** A `core_banking:read` tool token carries the case's
  `account_number`, set when the token is minted, after the API has checked the user may work the
  case. The MCP server refuses any call whose case or account differs from the token's, so it needs no
  database access and no user identity. Policy search tokens must not carry an account.
- **Stateless Streamable HTTP.** A new MCP server and transport per request, bound to that request's
  authenticated token. Only POST; JSON responses.
- **Resilience below the cache.** Per attempt: circuit breaker, then a pacer at 4 requests a second,
  then a 6 s timeout. Retries with exponential backoff and full jitter wrap that, honouring the legacy
  `RetryAfterMs`. The breaker only counts outages and timeouts: a rate limit or a refused request means
  the system is up.
- **Per-case cache.** Five minutes, partitioned by case and keyed by account, with concurrent identical
  calls sharing one request. Failures aren't cached.
- **Audit every call,** including refusals, against the token's case. The account is masked to its
  last four digits and outputs are reduced to counts. A call that can't be audited fails.

**Alternatives.**

- The `soap` package, which generates both sides from the WSDL: less code, a much larger dependency
  tree, and its encoding rules would be hidden.
- The MCP server looks up each case's account in Postgres: it would need database credentials and a
  user identity for row-level security, which a tool token doesn't carry.
- Stateful MCP sessions: a session would outlive the five-minute token, and sessions need sticky
  routing when the server scales out.
- Calling the legacy system as fast as callers ask and relying on retries: the rate limit faults would
  multiply, and a real legacy system would throttle or block us.

**Consequences.**

- The legacy system serves about one new case a second. At 20 requests a second the load test passes
  because 87% of calls repeat and come from the cache; a load of entirely new cases would back up and
  fail with `CORE_BANKING_BUSY`.
- The cache and pacer are per process. Run more than one instance and the combined rate could exceed
  the legacy limit; that needs a shared limiter (for example in DynamoDB) before scaling out.
- Data can be up to five minutes old within a case. That's acceptable for complaint handling, which
  works from history.
- The account number travels in the token, which is a base64 JWT, not encrypted. Tokens are only sent
  to tool servers over TLS and are never logged.
- An agent must pass the account number. In Phase 5 the PII proxy must give the model a placeholder
  and restore it before the tool call.
