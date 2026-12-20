import assert from "node:assert/strict";
import { test } from "node:test";
import { workerExecArgv } from "../../lib/worker-exec-argv.ts";
import { call, cleanupRoots, runtime, tempDir, write } from "./support.ts";

/**
 * specs/markdown-tool.md#parsing: the worker's `execArgv` comes from
 * `PI_DENT_WORKER_EXECARGV`, and a value that is not a JSON array of strings ends
 * the call as a tool error that names the variable.
 */

const NAME = "PI_DENT_WORKER_EXECARGV";

test("specs/markdown-tool.md#parsing: an unset, empty, or whitespace-only variable gives an empty execArgv", () => {
  assert.deepEqual(workerExecArgv({}), []);
  assert.deepEqual(workerExecArgv({ [NAME]: "" }), []);
  assert.deepEqual(workerExecArgv({ [NAME]: "  \n" }), []);
});

test("specs/markdown-tool.md#parsing: a JSON array of strings is the execArgv, in order and unchanged", () => {
  assert.deepEqual(workerExecArgv({ [NAME]: '["--foo","--bar=1"]' }), ["--foo", "--bar=1"]);
  assert.deepEqual(workerExecArgv({ [NAME]: '["--bar=1","--foo"]' }), ["--bar=1", "--foo"]);
});

test("specs/markdown-tool.md#parsing: invalid JSON, or JSON that is not an array of strings, throws naming the variable", () => {
  for (const value of ["not json", '["a", 1]', '{"a":1}']) {
    assert.throws(
      () => workerExecArgv({ [NAME]: value }),
      (error: unknown) => {
        return error instanceof Error && error.message.includes(NAME);
      },
    );
  }
});

test("specs/markdown-tool.md#parsing: a bad variable ends a call as a tool error naming it, and a valid one runs it", async () => {
  const previous = process.env[NAME];
  try {
    const dir = tempDir();
    const name = write(dir, "a.md", "# A\n\ntext\n");

    process.env[NAME] = "not json";
    const bad = await call(runtime(), dir, { action: "outline", path: name });
    assert.equal(bad.isError, true);
    assert.equal(bad.text.includes(NAME), true, bad.text);

    process.env[NAME] = '["--no-warnings"]';
    const good = await call(runtime(), dir, { action: "outline", path: name });
    assert.equal(good.isError, false, good.text);
    assert.equal(good.lines[1], "1-3 # A (3 lines)");
  } finally {
    if (previous === undefined) delete process.env[NAME];
    else process.env[NAME] = previous;
    cleanupRoots();
  }
});
