import { createContext, Script } from "node:vm";
import { textMatchesPattern } from "@nexus-form/shared";

const PATTERN_TIMEOUT_MS = 200;

const context: { run?: () => boolean } = createContext({});
const script = new Script("run()");

/**
 * 時間の上限つきでパターンを照合する。
 * safe-regex2 は `(a|a)*$` のような指数時間のパターンを見逃すため、
 * 実行時間そのものを制限してイベントループが止まり続けないようにする。
 *
 * @returns 一致・不一致。上限内に終わらなければ "timeout"
 */
export function matchPatternWithTimeout(
  value: string,
  pattern: string,
): boolean | "timeout" {
  context.run = () => textMatchesPattern(value, pattern);
  try {
    const matched: unknown = script.runInContext(context, {
      timeout: PATTERN_TIMEOUT_MS,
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
