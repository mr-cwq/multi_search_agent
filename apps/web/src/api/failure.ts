import type { AppErrorCategory, AppErrorCode } from "@msa/core/browser";

/**
 * The three ways a read can fail, as three types rather than one string.
 *
 * The reason they are three is that they have three different fixes: a contract
 * failure means the server and the page disagree about a shape, a refused failure
 * means the server said no and named why, and an unreachable failure means nothing
 * answered at all. Collapsing them into "something went wrong" makes every view
 * blame the user's network for a schema drift.
 *
 * `sentence` is not stored. It is derived by {@link describeFailure} so the wording
 * lives in one table and can be asserted without rendering anything.
 */
export type Failure =
  | {
      readonly kind: "contract";
      /** What a person should be told; the issues below are for a reader who wants detail. */
      readonly message: string;
      /** The field paths that disagreed. Never empty: a contract failure has a reason. */
      readonly issues: readonly string[];
    }
  | {
      readonly kind: "refused";
      readonly status: number;
      /** `null` when the body carried no code this build knows. */
      readonly code: AppErrorCode | null;
      /** `null` exactly when `code` is: the category is the code's, not the status's. */
      readonly category: AppErrorCategory | null;
      readonly message: string;
    }
  | {
      readonly kind: "unreachable";
      readonly reason: "refused" | "timeout" | "cancelled";
      readonly message: string;
    };

/**
 * Who owns a class of code, in one sentence. Exhaustive over `AppErrorCategory` by
 * type, so adding a category to core fails `pnpm typecheck` here instead of silently
 * falling through to a generic apology.
 *
 * This is the whole reason the door hands out `categoryOf`: a view groups by class,
 * and grouping by class is only honest if the classes are a closed set.
 */
const CATEGORY_SENTENCE: Readonly<Record<AppErrorCategory, string>> = {
  input: "请求被拒绝：发出去的东西不对",
  transport: "上游没有回答",
  semantic: "模型写回来的东西不合契约",
  policy: "这次运行被策略拒绝",
  budget: "预算已经用尽",
  cancel: "这次运行被取消",
  notfound: "没有这个对象",
  conflict: "状态冲突，先前的写入还在",
  internal: "服务端内部出错了",
};

/** One sentence per failure. Three kinds, never the same sentence for two of them. */
export function describeFailure(failure: Failure): string {
  switch (failure.kind) {
    case "contract":
      return `这台机器的回答不是这一版能读的形状（${String(failure.issues.length)} 处不符）`;

    case "refused":
      return failure.code === null || failure.category === null
        ? `请求被拒绝（HTTP ${String(failure.status)}），响应里没有可认的错误码`
        : `${CATEGORY_SENTENCE[failure.category]}（${failure.code}）`;

    case "unreachable":
      return failure.message;
  }
}

/** The sentence for a category on its own, for a view that groups by class. */
export function sentenceFor(category: AppErrorCategory): string {
  return CATEGORY_SENTENCE[category];
}
