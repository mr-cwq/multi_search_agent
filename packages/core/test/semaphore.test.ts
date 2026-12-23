import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createSemaphore } from "../src/application/semaphore.js";
import type { SemaphoreHandle } from "../src/application/semaphore.js";

/**
 * The slot primitive, tested for the two things it exists to get right: a
 * caller waits instead of being refused, and a caller that gives up stops
 * waiting immediately instead of when a slot happens to free.
 */

function semaphoreOf(capacity: number): SemaphoreHandle {
  const created = createSemaphore(capacity);
  assert.ok(created.ok);

  return created.value;
}

/** Lets every pending microtask run, so "still waiting" is an observation. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await Promise.resolve();
  }
}

describe("a semaphore", () => {
  it("refuses a capacity that is not a positive whole number", () => {
    for (const capacity of [0, -1, 1.5]) {
      const created = createSemaphore(capacity);
      assert.ok(!created.ok);
      expect(created.error.code).toBe("E_INPUT_INVALID_VALUE");
    }
  });

  it("hands out at most its capacity, and makes the rest wait", async () => {
    const slots = semaphoreOf(2);

    const first = await slots.acquire();
    const second = await slots.acquire();
    assert.ok(first.ok && second.ok);
    expect(slots.stats()).toEqual({ capacity: 2, inUse: 2, queued: 0 });

    let thirdArrived = false;
    const third = slots.acquire().then((held) => {
      thirdArrived = true;

      return held;
    });

    await settle();
    // Queued, not refused: the promise is still pending and nothing was thrown.
    expect(thirdArrived).toBe(false);
    expect(slots.stats().queued).toBe(1);

    first.value();

    const held = await third;
    assert.ok(held.ok);
    expect(slots.stats()).toEqual({ capacity: 2, inUse: 2, queued: 0 });
  });

  it("gives a released slot straight to the waiter that was queued longest", async () => {
    const slots = semaphoreOf(1);
    const held = await slots.acquire();
    assert.ok(held.ok);

    const order: string[] = [];
    const alice = slots.acquire().then((got) => {
      order.push("alice");
      assert.ok(got.ok);
      got.value();
    });
    const bob = slots.acquire().then((got) => {
      order.push("bob");
      assert.ok(got.ok);
      got.value();
    });
    await settle();
    expect(order).toEqual([]);

    held.value();
    await Promise.all([alice, bob]);
    expect(order).toEqual(["alice", "bob"]);
  });

  it("answers E_CANCELLED the moment a queued caller gives up", async () => {
    const slots = semaphoreOf(1);
    const held = await slots.acquire();
    assert.ok(held.ok);

    const controller = new AbortController();
    const queued = slots.acquire(controller.signal);
    await settle();
    expect(slots.stats().queued).toBe(1);

    controller.abort();

    const answered = await queued;
    assert.ok(!answered.ok);
    expect(answered.error.code).toBe("E_CANCELLED");
    // Out of the queue, and no slot consumed: the run that left must not leave a
    // phantom waiter behind for the next release to feed.
    expect(slots.stats()).toEqual({ capacity: 1, inUse: 1, queued: 0 });

    held.value();
    expect(slots.stats()).toEqual({ capacity: 1, inUse: 0, queued: 0 });
  });

  it("refuses a caller that is already cancelled instead of queueing it", async () => {
    const slots = semaphoreOf(1);
    const controller = new AbortController();
    controller.abort();

    const answered = await slots.acquire(controller.signal);
    assert.ok(!answered.ok);
    expect(answered.error.code).toBe("E_CANCELLED");
    expect(slots.stats()).toEqual({ capacity: 1, inUse: 0, queued: 0 });
  });

  it("releases once however many times a caller hands the slot back", async () => {
    const slots = semaphoreOf(1);
    const held = await slots.acquire();
    assert.ok(held.ok);

    held.value();
    held.value();
    held.value();

    expect(slots.stats()).toEqual({ capacity: 1, inUse: 0, queued: 0 });
    const again = await slots.acquire();
    assert.ok(again.ok);
  });

  it("releases the slot when the work under it throws", async () => {
    const slots = semaphoreOf(1);

    await expect(
      slots.run(() => Promise.reject(new Error("the work broke"))),
    ).rejects.toThrow("the work broke");

    expect(slots.stats()).toEqual({ capacity: 1, inUse: 0, queued: 0 });
  });

  it("runs the work in the slot and answers with its value", async () => {
    const slots = semaphoreOf(1);
    const answered = await slots.run(() => Promise.resolve(42));

    assert.ok(answered.ok);
    expect(answered.value).toBe(42);
    expect(slots.stats().inUse).toBe(0);
  });
});
