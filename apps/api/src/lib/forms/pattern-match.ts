import { createContext, Script } from "node:vm";
import { textMatchesPattern } from "@nexus-form/shared";

const PATTERN_TIMEOUT_MS = 200;
const PATTERN_BUDGET_MS = 500;

const context: { run?: () => boolean } = createContext({});
const script = new Script("run()");

/**
 * 時間の上限つきでパターンを照合する。
 * safe-regex2 は `(a|a)*$` のような指数時間のパターンを見逃すため、
 * 実行時間そのものを制限してイベントループが止まり続けないようにする。
 *
 * @returns 一致・不一致。上限内に終わらなければ "timeout"
 */
function matchPatternWithTimeout(
  value: string,
  pattern: string,
  timeoutMs: number,
): boolean | "timeout" {
  context.run = () => textMatchesPattern(value, pattern);
  try {
    const matched: unknown = script.runInContext(context, {
      timeout: timeoutMs,
    });
    return matched === true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
    ) {
      return "timeout";
    }
    throw error;
  }
}

export type PatternMatcher = (
  value: string,
  pattern: string,
) => boolean | "timeout";

/**
 * 1 回の送信で共有する時間枠を持つ照合関数を作る。
 * 値ごとの上限だけでは、多数の値を送るとその件数分だけ止められる。
 * 枠を使い切った後は照合せず "timeout" を返す。
 */
export function createPatternMatcher(
  budgetMs: number = PATTERN_BUDGET_MS,
): PatternMatcher {
  let remainingMs = budgetMs;
  return (value, pattern) => {
    const timeoutMs = Math.min(PATTERN_TIMEOUT_MS, Math.floor(remainingMs));
    if (timeoutMs < 1) return "timeout";
    const startedAt = performance.now();
    try {
      return matchPatternWithTimeout(value, pattern, timeoutMs);
    } finally {
      remainingMs -= performance.now() - startedAt;
    }
  };
}
