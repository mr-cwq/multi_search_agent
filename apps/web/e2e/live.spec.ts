import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { expect, fx, test } from "./support/env";

/**
 * Two things happy-dom cannot answer, in the one place a real `EventSource` exists.
 *
 * Case one: the page opens a stream and the log grows while the reader watches — the
 * events are written by **another process** (`resume.mjs`), so what the page shows has
 * arrived over the wire, not from its own render pass.
 *
 * Case two: the stream never opens. The page must give up, say so, and **stop asking** —
 * a page that retries forever is a page that hammers a dead backend. Half a minute is
 * waited out here on purpose: the claim is about the state after five failures, and a
 * shorter window would pass for a page that merely paused.
 */

const HERE = fileURLToPath(new URL(".", import.meta.url));
const WEB_ROOT = join(HERE, "..");

function resume(runId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(HERE, "fixtures", "resume.mjs"), runId], {
      cwd: WEB_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let noise = "";
    child.stdout.on("data", (chunk: Buffer) => {
      noise += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      noise += chunk.toString("utf8");
    });

    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`resume.mjs ${runId} exited ${String(code)}: ${noise.trim()}`));
    });
  });
}

test("在跑的 run：时间线自己长到终态，不重复、不倒退", async ({ page }) => {
  await page.goto(`/ui/runs/${encodeURIComponent(fx.runningRun)}`);

  // The stream is open: the banner says so, and says with a number how much has come
  // through it — zero, because nothing has been written since the snapshot. Waiting for
  // both is what guarantees the page was listening before the other process wrote: the
  // case is about arrival, not about a reload that happens to see the finished log.
  //
  // The counter's *growth* is not asserted: the fixture run finishes in about a second,
  // so the banner is at "已收到 0 条" and then at "已结束" with no window in between to
  // read a number out of. What can be asserted at this speed is the timeline's growth
  // below, which is the same claim about the same frames.
  await expect(page.locator("[role=status]")).toContainText("正在追");
  await expect(page.locator("[role=status]")).toContainText("已收到 0 条");

  // The timeline is the one list with `aria-live="off"` (`RunDetail.tsx`); the runs
  // already on the page are its own lines, and a class name here would be the CSS
  // module's hashed name, i.e. a coupling to a build detail rather than to the page.
  const timeline = page.locator('ol[aria-live="off"] > li');
  const before = await timeline.count();
  expect(before, "the snapshot had no lines at all").toBeGreaterThan(0);

  await resume(fx.runningRun);

  await expect(page.locator("[role=status]")).not.toContainText("正在追");
  await expect(page.locator("[role=status]")).toContainText("已结束");

  // Greater than the snapshot: the frames arrived. And every frame it rendered is one
  // event — a second connection replaying the log, or a reducer that appended instead
  // of replacing, shows up as a repeated sequence number.
  expect(await timeline.count()).toBeGreaterThan(before);

  const seqs = await timeline.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-seq")));
  expect(seqs.filter((seq) => seq === null), "a line with no sequence number").toEqual([]);
  expect(new Set(seqs).size, "the same event was rendered twice").toBe(seqs.length);
});

test("流打不开：横幅说出失败、指出原始日志，此后半分钟不再请求", async ({ page }) => {
  const asked: string[] = [];

  // The stream fails at the request stage, five times, which is what the page allows
  // before it stops trying. Page-scoped, so the global origin guard still sees the rest.
  await page.route("**/events*", (route) => {
    asked.push(route.request().url());

    return route.abort("failed");
  });

  await page.goto(`/ui/runs/${encodeURIComponent(fx.blockedRun)}`);

  const banner = page.locator("[role=status]");
  await expect(banner).toContainText("已停止重试", { timeout: 60_000 });
  await expect(banner.locator("button", { hasText: "点此重连" })).toBeVisible();
  // The log the reader came for is still one link away: giving up on the stream is not
  // giving up on the run.
  await expect(banner.locator("a")).toHaveAttribute("href", `/runs/${fx.blockedRun}`);

  const attempts = asked.length;
  // Five is `MAX_ERRORS` in `apps/web/src/live/follow.ts`, not a number read off the
  // page: the case is asserting the page's stated policy ("five failures, then stop"),
  // so a change to that policy *should* turn this red rather than pass silently.
  expect(attempts, "gave up without having tried").toBeGreaterThanOrEqual(5);

  // Thirty seconds of silence: a page that reopened the stream would add one here.
  await page.waitForTimeout(30_000);
  expect(asked.length, "the page kept asking after it said it had stopped").toBe(attempts);
});
