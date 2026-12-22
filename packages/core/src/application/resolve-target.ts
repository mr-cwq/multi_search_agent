import { checkAddresses, checkTargetUrl, classifyAddress } from "../domain/address.js";
import type { AppError } from "../domain/errors.js";
import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { FetchTarget } from "../ports/fetch.js";
import type { Resolver } from "../ports/resolver.js";

/**
 * Narrows a URL to a `FetchTarget`: what the adapter is allowed to dial, with
 * the list of addresses the socket must land on.
 *
 * The list is returned rather than recomputed later on purpose. Asking the
 * resolver again at connect time is how a name that answers "public" for the
 * check and "127.0.0.1" for the connection gets in; one question, one answer.
 */

export async function resolveTarget(
  resolver: Resolver,
  rawUrl: string,
): Promise<Result<FetchTarget, AppError>> {
  const dialable = checkTargetUrl(rawUrl);

  if (!dialable.ok) {
    return dialable;
  }

  const { scheme, host, port } = dialable.value;
  const literal = classifyAddress(host);
  const resolved: Result<readonly string[], AppError> =
    literal === "invalid" ? await resolver.resolve(host) : ok([host]);

  if (!resolved.ok) {
    return resolved;
  }

  const checked = checkAddresses(host, resolved.value);

  if (!checked.ok) {
    return checked;
  }

  return ok({ url: rawUrl, scheme, host, port, addresses: checked.value });
}
