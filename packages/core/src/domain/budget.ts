import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import { usdToMicroUsd } from "./pricing.js";
import type { DegradeReason } from "./run-event.js";

/**
 * The budget ledger: what a run may still spend, in integer micro dollars, split
 * into the two pockets ADR-0013 describes.
 *
 * **The ledger is a value.** Every operation returns a new one; nothing here
 * mutates. The number a run has spent is already a fact in the event log
 * (`usageOf` folds it), so this type is the *policy* on top of that fact — how
 * much of the remainder belongs to the report and how much to more research —
 * and a value is the shape a pure decision can be taken from.
 *
 * **Two pockets, one limit.** `spendableOf` is `limit - spent - reserve`. A
 * reserve that counted as spendable would not be a reserve: the last round would
 * spend it, and the run would end with no money for the report it promised.
 *
 * **Overspending is reported, not prevented.** A reserve is an estimate. When a
 * settlement costs more than its reserve, the difference is taken out of the
 * spendable balance (which may go negative) and handed back as an overrun, for
 * the caller to record as `run.degraded{budget_overrun}`. Refusing the charge
 * would mean lying about what was spent; hiding it would mean a report that
 * cannot explain the run's own cost.
 */

export interface BudgetLedger {
  readonly limitMicroUsd: number;
  readonly spentMicroUsd: number;
  /** Carved after `plan`, released when `synthesize` settles. Zero means "none". */
  readonly reserveMicroUsd: number;
}

/** The reserve is the estimate times 1.5, as a fraction so no float enters. */
const RESERVE_NUMERATOR = 3;
const RESERVE_DENOMINATOR = 2;

function invalid(field: string, message: string): AppError {
  return appError("E_INPUT_INVALID_VALUE", message, { field });
}

/**
 * A run's budget as a ledger. The dollar figure is converted once, here; every
 * comparison after this is an integer comparison.
 */
export function openBudget(budgetUsd: number): Result<BudgetLedger, AppError> {
  const limit = usdToMicroUsd(budgetUsd);

  if (!limit.ok) {
    return limit;
  }

  if (limit.value < 1) {
    return err(
      invalid(
        "budgetUsd",
        `a budget of ${String(budgetUsd)} is below one micro dollar, so no run could be held to it`,
      ),
    );
  }

  return ok({ limitMicroUsd: limit.value, spentMicroUsd: 0, reserveMicroUsd: 0 });
}

/** What is left to spend on *research*: the limit, less what is spent, less the reserve. */
export function spendableOf(ledger: BudgetLedger): number {
  return ledger.limitMicroUsd - ledger.spentMicroUsd - ledger.reserveMicroUsd;
}

/** Log a settlement against the limit. The reserve stays where it is. */
export function charge(ledger: BudgetLedger, microUsd: number): BudgetLedger {
  return { ...ledger, spentMicroUsd: ledger.spentMicroUsd + microUsd };
}

/** What the report is allowed to cost: the estimate, times 1.5, rounded up. */
export function reserveFor(estimateMicroUsd: number): number {
  return Math.ceil((estimateMicroUsd * RESERVE_NUMERATOR) / RESERVE_DENOMINATOR);
}

/**
 * Set the report's money aside, once `plan` knows what a report will cost.
 *
 * When the run cannot afford the whole reserve, it gets **none**: a partial
 * reserve would take money away from the rounds and still not pay for a report,
 * so the run would end with neither research nor a synthesis. The ADR's answer is
 * the other one — leave the money to the rounds and let the report be a list —
 * and `decideBudget` is where that shows up as `no_budget_for_synthesis`.
 */
export function carveReserve(ledger: BudgetLedger, estimateMicroUsd: number): BudgetLedger {
  const wanted = reserveFor(estimateMicroUsd);

  return spendableOf(ledger) >= wanted ? { ...ledger, reserveMicroUsd: wanted } : { ...ledger, reserveMicroUsd: 0 };
}

export interface SynthesisSettlement {
  readonly ledger: BudgetLedger;
  /** What the settlement cost beyond the reserve. Zero when it fitted. */
  readonly overrunMicroUsd: number;
}

/**
 * Release the reserve and log what synthesis actually cost.
 *
 * The reserve goes to zero either way — it has done its job the moment the
 * report is priced — and anything above it is returned as an overrun rather than
 * being absorbed by the limit, because a run whose spend silently exceeded its
 * budget is a run whose report lies about its own cost.
 */
export function settleSynthesis(ledger: BudgetLedger, actualMicroUsd: number): SynthesisSettlement {
  const overrun = actualMicroUsd - ledger.reserveMicroUsd;

  return {
    ledger: charge({ ...ledger, reserveMicroUsd: 0 }, actualMicroUsd),
    overrunMicroUsd: overrun > 0 ? overrun : 0,
  };
}

/** What the run is about to do, and what that is estimated to cost. */
export type BudgetIntent =
  | { readonly kind: "open_round"; readonly costMicroUsd: number }
  | {
      readonly kind: "send_queries";
      readonly costMicroUsd: number;
      /** How many queries the round wants to send, so a halving can be a number. */
      readonly queryCount: number;
    }
  | { readonly kind: "synthesize"; readonly costMicroUsd: number };

/**
 * What may happen next, in the fixed order ADR-0009 and ADR-0013 prescribe:
 * stop opening rounds, then halve the round's queries, and never shrink the
 * report — the report is the run's product, so the only question about it is
 * whether it can be paid for at all.
 *
 * `stop` is not a failure: it is the run narrowing what it promised. The caller
 * records it as `run.degraded{reason}` and carries on with what it has.
 */
export type BudgetDecision =
  | { readonly kind: "proceed" }
  | { readonly kind: "halve_queries"; readonly queries: number; readonly reason: "budget_query_halved" }
  | { readonly kind: "stop"; readonly reason: DegradeReason };


/**
 * The one decision function: given the ledger and what the run wants to do, may
 * it? Pure, total over the intents, and answered in the same order every time —
 * which is what makes a degrading run explainable after the fact.
 *
 * The hard ceiling is checked first and is an error, not a degrade: a single call
 * whose estimate exceeds the whole run budget cannot be made to fit by shrinking
 * anything (ADR-0009).
 */
export function decideBudget(
  ledger: BudgetLedger,
  intent: BudgetIntent,
): Result<BudgetDecision, AppError> {
  if (!Number.isInteger(intent.costMicroUsd) || intent.costMicroUsd < 0) {
    return err(
      invalid(
        "costMicroUsd",
        `an estimate must be a whole number of micro dollars, not ${String(intent.costMicroUsd)}`,
      ),
    );
  }

  if (intent.costMicroUsd > ledger.limitMicroUsd) {
    return err(
      appError(
        "E_BUDGET_EXCEEDED",
        `this step is estimated at ${String(intent.costMicroUsd)} micro dollars, more than the whole run budget of ${String(ledger.limitMicroUsd)}`,
        { costMicroUsd: String(intent.costMicroUsd), limitMicroUsd: String(ledger.limitMicroUsd) },
      ),
    );
  }

  switch (intent.kind) {
    case "open_round": {
      return ok(spendableOf(ledger) >= intent.costMicroUsd ? { kind: "proceed" } : { kind: "stop", reason: "budget_no_new_round" });
    }

    case "send_queries": {
      // Checked before the money is looked at: a round that claims to send no
      // query is a caller bug whatever the ledger says, and answering "proceed"
      // would hide it.
      if (!Number.isInteger(intent.queryCount) || intent.queryCount < 1) {
        return err(
          invalid("queryCount", `a round sends at least one query, not ${String(intent.queryCount)}`),
        );
      }

      const spendable = spendableOf(ledger);

      if (spendable >= intent.costMicroUsd) {
        return ok({ kind: "proceed" });
      }

      // One halving, never a loop: half the queries at half the estimate, and if
      // that does not fit either the round ends. Repeated halving would turn the
      // shrink into a search for one query that fits, which is not a round.
      const halved = Math.floor(intent.queryCount / 2);

      if (halved >= 1 && spendable >= Math.ceil(intent.costMicroUsd / 2)) {
        return ok({ kind: "halve_queries", queries: halved, reason: "budget_query_halved" });
      }

      return ok({ kind: "stop", reason: "budget_no_new_round" });
    }

    case "synthesize": {
      // Paid for out of the reserve, never out of what research has left: the
      // reserve exists so that this question has an answer that does not depend
      // on how the rounds went.
      return ok(
        ledger.reserveMicroUsd >= intent.costMicroUsd
          ? { kind: "proceed" }
          : { kind: "stop", reason: "no_budget_for_synthesis" },
      );
    }

    default: {
      const unhandled: never = intent;

      return err(
        invalid("intent", `unknown budget intent ${JSON.stringify(unhandled)}`),
      );
    }
  }
}