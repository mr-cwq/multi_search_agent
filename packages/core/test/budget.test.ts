import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { carveReserve, charge, decideBudget, openBudget, settleSynthesis, spendableOf } from "../src/domain/budget.js";
import { parseRunEventPayload } from "../src/contracts/run-event.js";

/**
 * The ledger is where "can this run afford one more thing" is answered, so the
 * tests here are about two pockets and integer arithmetic, never about a float.
 *
 * Seam: the exported value functions of `domain/budget.ts`. Nothing below has an
 * adapter — the scheduler that spends arrives in a later ticket and will call
 * exactly these.
 */

function opened(usd: number): ReturnType<typeof openBudget> {
  return openBudget(usd);
}

describe("the budget ledger", () => {
  it("opens at the whole micro dollars a budget buys, with nothing spent", () => {
    const ledger = opened(0.01);

    assert.equal(ledger.ok, true, ledger.ok ? "" : `${ledger.error.code}: ${ledger.error.message}`);
    if (!ledger.ok) {
      return;
    }

    assert.equal(ledger.value.limitMicroUsd, 10_000, "one cent is ten thousand micro dollars");
    assert.equal(ledger.value.spentMicroUsd, 0);
    assert.equal(ledger.value.reserveMicroUsd, 0);
    assert.equal(spendableOf(ledger.value), 10_000);
  });

  it("refuses a limit no run could be held to", () => {
    for (const usd of [0, -0.01, Number.NaN, 0.0000004]) {
      const ledger = opened(usd);

      assert.equal(ledger.ok, false, `${String(usd)} was opened as a budget`);
      if (!ledger.ok) {
        assert.equal(ledger.error.code, "E_INPUT_INVALID_VALUE");
      }
    }
  });

  it("charges a settlement without touching the ledger it was handed", () => {
    const openedLedger = opened(0.01);

    assert.equal(openedLedger.ok, true);
    if (!openedLedger.ok) {
      return;
    }

    const charged = charge(openedLedger.value, 450);

    assert.equal(charged.spentMicroUsd, 450);
    assert.equal(spendableOf(charged), 9_550);
    assert.equal(openedLedger.value.spentMicroUsd, 0, "the ledger is a value, not a counter");
  });
});

describe("the report reserve", () => {
  function ledgerOf(usd: number): { limitMicroUsd: number; spentMicroUsd: number; reserveMicroUsd: number } {
    const opened = openBudget(usd);

    if (!opened.ok) {
      throw new Error(`openBudget(${String(usd)}) failed: ${opened.error.message}`);
    }

    return opened.value;
  }

  it("sets aside one and a half times the estimate, out of the spendable balance", () => {
    const carved = carveReserve(ledgerOf(0.01), 3000);

    assert.equal(carved.reserveMicroUsd, 4_500, "3000 x 1.5");
    assert.equal(spendableOf(carved), 5_500, "the reserved money is not spendable");
    assert.equal(carved.spentMicroUsd, 0, "setting money aside is not spending it");
  });

  it("sets aside the whole reserve when it fits to the micro dollar", () => {
    // Three micro dollars of budget, an estimate of two: 2 x 1.5 = 3, exactly.
    const carved = carveReserve(ledgerOf(0.000003), 2);

    assert.equal(carved.reserveMicroUsd, 3);
    assert.equal(spendableOf(carved), 0);
  });

  it("sets aside nothing rather than part of it when the run is one micro dollar short", () => {
    // Two micro dollars of budget, the same estimate: 3 wanted, 2 available.
    const carved = carveReserve(ledgerOf(0.000002), 2);

    assert.equal(carved.reserveMicroUsd, 0, "a partial reserve would starve the rounds and still not pay");
    assert.equal(spendableOf(carved), 2, "the money stays with the rounds");
  });

  it("holds nothing back for a report that is estimated to cost nothing", () => {
    const carved = carveReserve(ledgerOf(0.01), 0);

    assert.equal(carved.reserveMicroUsd, 0);
    assert.equal(spendableOf(carved), 10_000);
  });
});

describe("settling the report", () => {
  function carved(usd: number, estimate: number): { limitMicroUsd: number; spentMicroUsd: number; reserveMicroUsd: number } {
    const opened = openBudget(usd);

    if (!opened.ok) {
      throw new Error(`openBudget(${String(usd)}) failed: ${opened.error.message}`);
    }

    return carveReserve(opened.value, estimate);
  }

  it("releases the reserve and logs what the report actually cost", () => {
    // 10000 limit, 4425 reserve after carving 2950 x 1.5 -> 4425.
    const settled = settleSynthesis(carved(0.01, 2950), 4000);

    assert.equal(settled.ledger.reserveMicroUsd, 0, "the reserve is released once the report is priced");
    assert.equal(settled.ledger.spentMicroUsd, 4000);
    assert.equal(spendableOf(settled.ledger), 6_000);
    assert.equal(settled.overrunMicroUsd, 0, "a report inside its reserve is not an overrun");
  });

  it("reports what a report cost beyond its reserve instead of swallowing it", () => {
    const settled = settleSynthesis(carved(0.01, 1000), 1800);

    assert.equal(settled.overrunMicroUsd, 300, "1800 spent against a 1500 reserve");
    assert.equal(settled.ledger.spentMicroUsd, 1800);
    assert.equal(spendableOf(settled.ledger), 8_200, "the difference comes out of the spendable balance");
  });

  it("lets the spendable balance go negative rather than pretend the overrun did not happen", () => {
    // 999 of limit, all of it reserved (667 x 1.5 would be 1001, which does not
    // fit), and a settlement of 1000: one micro of overrun, and the balance is
    // negative by exactly that much.
    const settled = settleSynthesis(carved(0.000999, 666), 1000);

    assert.equal(settled.overrunMicroUsd, 1);
    assert.equal(spendableOf(settled.ledger), -1);
  });
});

describe("the degrade decision", () => {
  function ledgerOf(usd: number, spent = 0): { limitMicroUsd: number; spentMicroUsd: number; reserveMicroUsd: number } {
    const opened = openBudget(usd);

    if (!opened.ok) {
      throw new Error(`openBudget(${String(usd)}) failed: ${opened.error.message}`);
    }

    return charge(opened.value, spent);
  }

  function decision(ledger: ReturnType<typeof ledgerOf>, intent: Parameters<typeof decideBudget>[1]): string {
    const decided = decideBudget(ledger, intent);

    if (!decided.ok) {
      return `${decided.error.code}`;
    }

    return decided.value.kind === "stop" ? `stop:${decided.value.reason}` : decided.value.kind;
  }

  it("opens a round when the money is there", () => {
    assert.equal(decision(ledgerOf(0.01), { kind: "open_round", costMicroUsd: 2_000 }), "proceed");
  });

  it("opens no new round when one more would cost more than is left", () => {
    // One cent, 8000 spent: 2000 left, a round costs 2001.
    assert.equal(
      decision(ledgerOf(0.01, 8_000), { kind: "open_round", costMicroUsd: 2_001 }),
      "stop:budget_no_new_round",
    );
  });

  it("opens the round when the cost is exactly what is left, to the micro dollar", () => {
    assert.equal(
      decision(ledgerOf(0.01, 8_000), { kind: "open_round", costMicroUsd: 2_000 }),
      "proceed",
    );
  });

  it("does not degrade for a round that is estimated to cost nothing", () => {
    // The boundary the ledger exists to get right: nothing left, nothing needed.
    assert.equal(decision(ledgerOf(0.01, 10_000), { kind: "open_round", costMicroUsd: 0 }), "proceed");
  });

  it("halves the round's queries before giving up on the round", () => {
    // 1000 left, six queries estimated at 1500: half the queries cost 750.
    assert.equal(
      decision(ledgerOf(0.01, 9_000), { kind: "send_queries", costMicroUsd: 1_500, queryCount: 6 }),
      "halve_queries",
    );
  });

  it("gives up on the round's queries when even half of them would not fit", () => {
    // 1000 left, six queries at 3000: half is 1500, which is still too much.
    assert.equal(
      decision(ledgerOf(0.01, 9_000), { kind: "send_queries", costMicroUsd: 3_000, queryCount: 6 }),
      "stop:budget_no_new_round",
    );
  });

  it("cannot halve a single query down to something worth sending", () => {
    assert.equal(
      decision(ledgerOf(0.01, 9_000), { kind: "send_queries", costMicroUsd: 1_500, queryCount: 1 }),
      "stop:budget_no_new_round",
    );
  });

  it("sends the queries whole when they fit", () => {
    assert.equal(
      decision(ledgerOf(0.01), { kind: "send_queries", costMicroUsd: 1_500, queryCount: 6 }),
      "proceed",
    );
  });

  it("pays for the report out of its reserve, and never halves it", () => {
    const carved = carveReserve(ledgerOf(0.01), 3_000);

    assert.equal(decision(carved, { kind: "synthesize", costMicroUsd: 4_000 }), "proceed");
    // 4000 against a 4500 reserve: nothing is left for research, and the report
    // still runs — the one thing a shrink never touches.
    assert.equal(spendableOf(carved), 5_500);
  });

  it("signals a list draft when even the reserve cannot pay for a report", () => {
    const carved = carveReserve(ledgerOf(0.000002), 2);

    assert.equal(carved.reserveMicroUsd, 0);
    assert.equal(
      decision(carved, { kind: "synthesize", costMicroUsd: 2 }),
      "stop:no_budget_for_synthesis",
    );
  });

  it("lets a report that costs nothing through even with nothing reserved", () => {
    assert.equal(decision(ledgerOf(0.01), { kind: "synthesize", costMicroUsd: 0 }), "proceed");
  });

  it("refuses a single call whose estimate exceeds the whole run budget", () => {
    // ADR-0009: that is the hard ceiling, not a degrade — a call that cannot fit
    // in the run cannot be made cheaper by shrinking the run.
    for (const intent of [
      { kind: "open_round", costMicroUsd: 10_001 },
      { kind: "synthesize", costMicroUsd: 10_001 },
      { kind: "send_queries", costMicroUsd: 10_001, queryCount: 6 },
    ] as const) {
      assert.equal(decision(ledgerOf(0.01), intent), "E_BUDGET_EXCEEDED");
    }
  });
});

describe("an overrun is a fact the log can hold", () => {
  it("has a degrade reason of its own that the contract accepts", () => {
    // ADR-0013: a settlement beyond the reserve is recorded, never swallowed. A
    // reason missing from the closed list would make that impossible to log —
    // the charge would have to be hidden instead.
    const parsed = parseRunEventPayload({
      type: "run.degraded",
      reason: "budget_overrun",
      atRound: 2,
      detail: "the report cost 300 micro dollars more than its reserve",
    });

    assert.equal(parsed.ok, true, parsed.ok ? "" : `${parsed.error.code}: ${parsed.error.message}`);
  });
});