import { GoldenError, type Sql } from "@armada/core";

export interface ResourceBudget {
  signal: AbortSignal;
  expired(): boolean;
}

export function resourceSql(sql: Sql, budget?: ResourceBudget) {
  const expired = () => new GoldenError("conflict", "Resource sampling expired.");
  const check = () => {
    if (budget && (budget.signal.aborted || budget.expired())) throw expired();
  };
  async function transaction<T>(work: (tx: Sql) => Promise<T>) {
    if (!sql.transaction) throw new GoldenError("conflict", "Atomic resource sampling is unavailable.");
    check();
    let handedOff = false;
    const cancellation = budget && Promise.withResolvers<never>();
    const cancel = () =>
      cancellation?.reject(
        handedOff ? new GoldenError("conflict", "Resource sampling commit outcome is unknown.") : expired(),
      );
    budget?.signal.addEventListener("abort", cancel, { once: true });
    try {
      const pending = sql.transaction(async (tx) => {
        check();
        await tx.query("select set_config('lock_timeout','250ms',true),set_config('statement_timeout','1s',true)");
        check();
        const result = await work(tx);
        check();
        handedOff = true;
        return result;
      });
      return await (cancellation ? Promise.race([pending, cancellation.promise]) : pending);
    } catch (error) {
      const db = error as { errno?: string; code?: string };
      const code = db?.errno ?? db?.code;
      if (code === "55P03" || code === "57014") throw new GoldenError("conflict", "Resource sampling is busy.");
      throw error;
    } finally {
      budget?.signal.removeEventListener("abort", cancel);
    }
  }
  return {
    transaction,
    query: <T>(text: string, params?: unknown[]) => transaction((tx) => tx.query<T>(text, params)),
  };
}
