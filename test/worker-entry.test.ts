import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

// specs/markdown-tool.md#parsing: a worker starts from the plain JavaScript entry, without
// `execArgv`, loads its TypeScript through jiti, and keeps the transform cache in the session's
// own directory, none without one. The asar half of the entry rule can be checked only in the host
// app (specs/markdown-tool.md#specification-gaps).

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "worker-entry-"));
// Stands in for a shared temporary folder; not `root` itself, which jiti ignores as TMPDIR when it
// is also the cwd.
const sharedTmp = join(root, "tmp");
mkdirSync(sharedTmp);
after(() => rmSync(root, { recursive: true, force: true }));

/** A copy of the package under `<root>/node_modules`, its dependencies linked from the checkout. */
function installedCopy(): string {
  const pkg = join(root, "node_modules", "pi-dent-markdown");
  if (existsSync(pkg)) return pkg;
  mkdirSync(pkg, { recursive: true });
  cpSync(join(repo, "package.json"), join(pkg, "package.json"));
  cpSync(join(repo, "lib"), join(pkg, "lib"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(pkg, "node_modules"), "dir");
  return pkg;
}

/** A `check` job for the worker's protocol (`lib/markdown-worker.ts`). */
const CHECK_JOB = {
  kind: "check",
  params: { action: "outline", path: "a.md" },
  text: "",
  revision: "",
  hadBom: false,
  display: "a.md",
  absolute: "",
};

/** The first message of a worker of the installed copy, started without loader flags. */
async function firstMessage(env: { session?: string }): Promise<{
  spentMs: number;
  reply?: unknown;
  failure?: string;
}> {
  const pkg = installedCopy();
  const sessionEnv: Record<string, string | undefined> = { ...process.env, TMPDIR: sharedTmp };
  if (env.session === undefined) delete sessionEnv.PI_DENT_SESSION_DIR;
  else sessionEnv.PI_DENT_SESSION_DIR = env.session;
  const worker = new Worker(join(pkg, "lib", "markdown-worker.mjs"), {
    execArgv: [],
    env: sessionEnv,
    stderr: true,
  });
  let stderr = "";
  worker.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  worker.postMessage({ job: CHECK_JOB, spentMs: 0, limitMs: 10_000 });
  const message = await new Promise<Record<string, unknown>>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("the worker exited without a reply")));
  });
  await worker.terminate();
  assert.equal(stderr, "", "the worker writes no warning");
  assert.equal(typeof message.spentMs, "number");
  return message as { spentMs: number; reply?: unknown; failure?: string };
}

test("the Markdown worker runs a job when the package is installed under node_modules", async () => {
  const session = join(root, "session");
  const message = await firstMessage({ session });
  assert.equal(message.failure, undefined);
  assert.deepEqual(message.reply, {
    text: "",
    details: { kind: "outline", path: "a.md", revision: "" },
    isError: false,
  });
  assert.deepEqual(readdirSync(sharedTmp), [], "no cache outside the session's directory");
  assert.notDeepEqual(
    readdirSync(join(session, "tmp", "jiti")),
    [],
    "the transform cache is in the session's directory",
  );
});

test("the Markdown worker keeps no transform cache without a session directory", async () => {
  const pkg = installedCopy();
  const message = await firstMessage({ session: undefined });
  assert.equal(message.failure, undefined);
  assert.deepEqual(message.reply, {
    text: "",
    details: { kind: "outline", path: "a.md", revision: "" },
    isError: false,
  });
  assert.deepEqual(readdirSync(sharedTmp), [], "no cache outside a session");
  assert.equal(existsSync(join(pkg, "node_modules", ".cache")), false, "no cache in the install");
});
