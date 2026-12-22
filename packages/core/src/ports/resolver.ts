import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";

/**
 * Turns a hostname into the addresses behind it. It is a port, not a function,
 * because tests and the replay mode have to answer without asking a real DNS
 * server — and because a name that answers twice with different addresses is
 * something the caller has to be able to see, not something to hide.
 */
export interface Resolver {
  /** Every A and AAAA record, in the order the system returned them. */
  resolve(host: string): Promise<Result<readonly string[], AppError>>;
}
