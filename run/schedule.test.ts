import { describe, expect, it } from "vitest";

import { createSemaphore } from "../packages/core/src/application/semaphore.js";

import { citationFor, createHarness, planAnswer, reportAnswer, startedOk } from "./support/harness.js";
import type { ScriptTurn } from "./support/harness.js";
import { endedSteps } from "./support/log.js";
import { createOfflineWorld } from "./support/offline.js";
import { createPark } from "./support/park.js";
import type { Park } from "./support/park.js";

/**
 * The scheduler's three promises, in a suite that runs in milliseconds.
 *
 * - **Order** — a run is a plan, up to N rounds, one report, and the log says so.
 * - **A socket budget** — how many pages one process may have open at once.
 * - **One model slot** — two runs on one machine take turns at the model, because
 *   a second concurrent call buys no speed and makes the bill unattributable.
 *
 * None of the three is observable from a fake that answers instantly, so the
 * world parks its requests and the test decides when they leave.
 */

function turn(text: string): ScriptTurn {
  return { text, usage: { inputTokens: 120, outputTokens: 40 } };
}

function tick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** Lets one parked request through per turn until the work is done. */
async function pump(park: Park, work: Promise<unknown>): Promise<void> {
  let settled = false;
  const tracked = work.then(() => {
    settled = true;
  });

  while (!settled) {
    await tick();
    park.release(1);
  }

  await tracked;
}

describe("the order a run happens in", () => {
  it("plans, runs its round, then writes one report — and nothing happens twice", async () => {
    const world = createOfflineWorld({ host: "order.fixture.test" });
    const harness = createHarness({
      world,
      // One round, so "the order" is the four steps of one round and not a
      // corroboration loop the fixture's single page can never satisfy.
      maxRounds: 1,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor("order.fixture.test")))],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("succeeded");
    expect(endedSteps(harness.events())).toEqual([
      "plan:succeeded",
      "retrieve-r1:succeeded",
      "synthesize:succeeded",
    ]);
    // The plan's queries are the ones searched, in order: the plan owns them.
    expect(world.searches).toEqual(["fts5 ranking", "fts5 column weights", "fts5 external content"]);
    expect(harness.scriptCursor()).toBe(2);
  });
});

describe("the socket budget", () => {
  const twoRuns = (socketBudget: number) => {
    const world = createOfflineWorld({
      host: "a.sockets.fixture.test",
      socketBudget,
      parkPages: true,
    });
    const script = (host: string): ScriptTurn[] => [
      turn(planAnswer()),
      turn(reportAnswer(citationFor(host))),
    ];
    const a = createHarness({ world, host: "a.sockets.fixture.test", maxRounds: 1, script: script("a.sockets.fixture.test") });
    const b = createHarness({ world, host: "b.sockets.fixture.test", maxRounds: 1, script: script("b.sockets.fixture.test") });

    return { world, both: Promise.all([startedOk(a), startedOk(b)]) };
  };

  it("lets two runs hold a page each when the budget is two", async () => {
    const { world, both } = twoRuns(2);

    // Neither is released until both are inside, so `peak` is the budget at work
    // rather than the order the two runs happened to reach the gate.
    await world.park.whenParked(2);
    expect(world.park.peak()).toBe(2);

    await pump(world.park, both);

    expect(world.park.peak()).toBe(2);
  });

  it("makes the second run wait when the budget is one", async () => {
    const { world, both } = twoRuns(1);

    await world.park.whenParked(1);
    await tick();
    // The second run wants a page too, and the gate is holding it at the slot.
    expect(world.park.peak()).toBe(1);

    await pump(world.park, both);

    expect(world.park.peak()).toBe(1);
  });
});

describe("the model slot", () => {
  it("makes two runs take turns, so one process never talks to the model twice at once", async () => {
    const world = createOfflineWorld({ host: "slots.fixture.test" });
    const slots = createSemaphore(1);
    if (!slots.ok) {
      throw slots.error;
    }

    // One park for both runs: it is the *shared* slot this case is about, and a
    // park per run would let each hold its own call while the other waits.
    const model = createPark();

    const a = createHarness({
      world,
      host: "a.slots.fixture.test",
      maxRounds: 1,
      slots: slots.value,
      parkModel: model,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor("a.slots.fixture.test")))],
    });
    const b = createHarness({
      world,
      host: "b.slots.fixture.test",
      maxRounds: 1,
      slots: slots.value,
      parkModel: model,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor("b.slots.fixture.test")))],
    });

    const both = Promise.all([startedOk(a), startedOk(b)]);

    // One call inside, and the other run's plan is queued for the slot rather
    // than talking to the provider over it.
    await model.whenParked(1);
    await tick();
    expect(model.peak()).toBe(1);

    await pump(model, both);

    expect(model.peak()).toBe(1);
  });
});
