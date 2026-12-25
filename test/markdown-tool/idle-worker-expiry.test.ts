import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { call, cleanupRoots, runtime, tempDir, write } from "./support.ts";
import { watchWorkers } from "./worker-watch.ts";

// Why: a file of its own, so no idle worker's timer predates the fake clock of this test.

const workers = watchWorkers();

test("specs/markdown-tool.md#parsing: the idle worker is terminated once it has been idle for 60000 ms", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", "# Doc\n\ntext\n");
    const params = { action: "outline", path: name };
    await call(runtime(), dir, params);
    assert.equal(workers.started(), 1);

    // Just short of the bound the worker is still the idle one, and its idle time starts again.
    mock.timers.tick(59_999);
    await call(runtime(), dir, params);
    mock.timers.tick(59_999);
    await call(runtime(), dir, params);
    assert.equal(workers.started(), 1);
    assert.equal(workers.alive().length, 1);

    mock.timers.tick(60_000);
    await workers.aliveAtMost(0);
    await call(runtime(), dir, params);
    assert.equal(workers.started(), 2);
  } finally {
    mock.timers.reset();
    cleanupRoots();
  }
});
