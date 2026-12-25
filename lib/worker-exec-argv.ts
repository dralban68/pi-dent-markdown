/**
 * The `execArgv` of every worker thread of the package, from `PI_DENT_WORKER_EXECARGV`
 * (specs/markdown-tool.md#parsing): read at the start of each call; unset, empty, or
 * only whitespace it is empty; otherwise it must be a JSON array of strings, kept in
 * order and unchanged. Anything else throws, so the worker does not start.
 */

/** The worker's `execArgv` (specs/markdown-tool.md#parsing); throws when the variable is not a JSON array of strings. */
export function workerExecArgv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.PI_DENT_WORKER_EXECARGV;
  if (raw === undefined || raw.trim() === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(
      "PI_DENT_WORKER_EXECARGV is not valid JSON; it must be a JSON array of strings",
    );
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(
      "PI_DENT_WORKER_EXECARGV is not an array of strings; it must be a JSON array of strings",
    );
  }
  return value;
}
