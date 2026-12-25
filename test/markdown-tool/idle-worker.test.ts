import assert from "node:assert/strict";
import { test } from "node:test";
import { markdownRuntime } from "../../lib/markdown-tool.ts";
import { call, cleanupRoots, runtime, tempDir, write } from "./support.ts";
import { watchWorkers } from "./worker-watch.ts";

/**
 * specs/markdown-tool.md#parsing: a call runs on the package's idle worker and starts none,
 * overlapping calls run on a worker each, and a call that ends by the abort or by the budget
 * terminates its worker.
 */

const NAME = "PI_DENT_WORKER_EXECARGV";
const DOCUMENT = "# Doc\n\ntext\n\n## Two\n\nmore\n";
const workers = watchWorkers();

/** A file whose parse takes hundreds of milliseconds: many nested lists and block quotes. */
function slowText(items: number): string {
  const lines: string[] = [];
  for (let index = 0; index < items; index += 1) {
    lines.push(`> quote ${index}`, "> more", `- item ${index}`, `  - nested ${index}`, "");
  }
  return ["# Slow", "", ...lines, "## Last", "", "text", ""].join("\n");
}

/** Run `body` with the variable set to `value`, or unset, and put it back. */
async function withExecArgv(value: string | undefined, body: () => Promise<void>): Promise<void> {
  const previous = process.env[NAME];
  try {
    if (value === undefined) delete process.env[NAME];
    else process.env[NAME] = value;
    await body();
  } finally {
    if (previous === undefined) delete process.env[NAME];
    else process.env[NAME] = previous;
  }
}

test("specs/markdown-tool.md#parsing: a call runs on the idle worker when it started with the call's execArgv, with the result of a new worker", async () => {
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", DOCUMENT);
    const params = { action: "read", path: name, section: "Two" };

    // Whatever the idle worker was, this call leaves one started with --no-warnings.
    await withExecArgv('["--no-warnings"]', async () => {
      assert.equal((await call(runtime(), dir, params)).isError, false);
    });
    await workers.aliveAtMost(1);
    const [flagged] = workers.alive();

    await withExecArgv(undefined, async () => {
      // The idle worker started with another execArgv: it is terminated, and the call starts one.
      const before = workers.started();
      const onNew = await call(runtime(), dir, params);
      assert.equal(workers.started(), before + 1);
      await workers.aliveAtMost(1);
      assert.notEqual(workers.alive()[0], flagged);

      // The same execArgv: the calls start no worker, whatever runtime makes them.
      const onIdle = await call(runtime(), dir, params);
      const other = await call(markdownRuntime({ home: dir }), dir, params);
      assert.equal(workers.started(), before + 1);
      assert.equal(onNew.isError, false, onNew.text);
      assert.deepEqual(onIdle, onNew);
      assert.deepEqual(other, onNew);
    });

    // A bad value ends the call before any worker runs it, and the idle worker stays.
    const before = workers.started();
    await withExecArgv("not json", async () => {
      const bad = await call(runtime(), dir, params);
      assert.equal(bad.isError, true);
      assert.equal(bad.text.includes(NAME), true, bad.text);
    });
    await withExecArgv(undefined, async () => {
      assert.equal((await call(runtime(), dir, params)).isError, false);
    });
    assert.equal(workers.started(), before);
  } finally {
    cleanupRoots();
  }
});

test("specs/markdown-tool.md#parsing: calls that overlap run on a worker each, and one of the workers stays idle", async () => {
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", DOCUMENT);
    const instance = runtime();
    const params = { action: "outline", path: name };
    await call(instance, dir, params);
    await workers.aliveAtMost(1);
    const before = workers.started();

    // The first call takes the idle worker; the two others find none and start their own.
    const outcomes = await Promise.all([
      call(instance, dir, params),
      call(instance, dir, params),
      call(instance, dir, params),
    ]);
    for (const outcome of outcomes) assert.equal(outcome.lines[1], "1-7 # Doc (7 lines)");
    assert.equal(workers.started(), before + 2);

    await workers.aliveAtMost(1);
    assert.equal(workers.alive().length, 1);
    await call(instance, dir, params);
    assert.equal(workers.started(), before + 2);
  } finally {
    cleanupRoots();
  }
});

test("specs/markdown-tool.md#parsing: a call that ends by the abort or by the budget terminates its worker, and the next call starts one", async () => {
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", DOCUMENT);
    const slow = write(dir, "slow.md", slowText(8000));
    const ends: Record<string, () => Promise<string>> = {
      "Markdown aborted": async () => {
        const controller = new AbortController();
        const pending = runtime().execute({
          params: { action: "outline", path: slow },
          cwd: dir,
          signal: controller.signal,
        });
        // Abort once the worker is parsing: the parse takes several hundred ms.
        await new Promise((resolve) => setTimeout(resolve, 50));
        controller.abort();
        const first = (await pending).content[0];
        return first?.type === "text" ? first.text : "";
      },
      "slow.md could not be parsed within 100 ms; Markdown cannot handle this file": async () =>
        (
          await call(markdownRuntime({ parseBudgetMs: 100 }), dir, {
            action: "outline",
            path: slow,
          })
        ).text,
    };
    for (const [text, end] of Object.entries(ends)) {
      await call(runtime(), dir, { action: "outline", path: name });
      await workers.aliveAtMost(1);
      assert.equal(workers.alive().length, 1, "the call before left an idle worker");

      assert.equal(await end(), text);
      await workers.aliveAtMost(0);

      const before = workers.started();
      const next = await call(runtime(), dir, { action: "outline", path: name });
      assert.equal(next.lines[1], "1-7 # Doc (7 lines)");
      assert.equal(workers.started(), before + 1);
    }
  } finally {
    cleanupRoots();
  }
});
