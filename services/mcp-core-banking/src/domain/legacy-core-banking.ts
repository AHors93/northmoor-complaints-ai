import type { CoreBanking, DateRange } from './records.ts';
import { withRetry, type CircuitBreaker, type Pacer, type RetryOptions } from './resilience.ts';
import { toAccountSummary, toCustomer, toFeeHistory, toTransactionList } from './translate.ts';

export interface LegacyTransport {
  invoke(
    operation: 'GetCustomer' | 'GetAccountSummary' | 'GetTransactions' | 'GetFeeHistory',
    params: Readonly<Record<string, string>>,
  ): Promise<unknown>;
}

export interface LegacyCoreBankingDeps {
  readonly transport: LegacyTransport;
  readonly breaker: CircuitBreaker;
  readonly pacer: Pacer;
  readonly retry: RetryOptions;
}

const legacyDate = (iso: string) => iso.replaceAll('-', '');

/** The legacy SOAP system behind the JSON port, made resilient. */
export class LegacyCoreBanking implements CoreBanking {
  readonly #deps: LegacyCoreBankingDeps;

  constructor(deps: LegacyCoreBankingDeps) {
    this.#deps = deps;
  }

  /** Each attempt: fail fast if the circuit is open, wait for a slot, then call once. */
  #call(...[operation, params]: Parameters<LegacyTransport['invoke']>): Promise<unknown> {
    const { transport, breaker, pacer, retry } = this.#deps;
    return withRetry(
      () =>
        breaker.run(async () => {
          await pacer.wait();
          return transport.invoke(operation, params);
        }),
      retry,
    );
  }

  async getCustomer(accountNumber: string) {
    return toCustomer(await this.#call('GetCustomer', { AccountNumber: accountNumber }));
  }

  async getAccountSummary(accountNumber: string) {
    return toAccountSummary(
      await this.#call('GetAccountSummary', { AccountNumber: accountNumber }),
    );
  }

  async getTransactions(accountNumber: string, range: DateRange) {
    const body = await this.#call('GetTransactions', {
      AccountNumber: accountNumber,
      ...(range.from !== undefined && { FromDate: legacyDate(range.from) }),
      ...(range.to !== undefined && { ToDate: legacyDate(range.to) }),
    });
    return toTransactionList(accountNumber, body);
  }

  async getFeeHistory(accountNumber: string) {
    return toFeeHistory(
      accountNumber,
      await this.#call('GetFeeHistory', { AccountNumber: accountNumber }),
    );
  }
}
