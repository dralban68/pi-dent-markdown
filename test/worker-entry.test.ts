import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";

// specs/markdown-tool.md#parsing: a worker starts from the plain JavaScript entry, with `execArgv`
// empty, loads its TypeScript through jiti, and keeps the transform cache in the session's own
// directory, none without one. The asar half of the entry rule can be checked only in the host app
// (specs/markdown-tool.md#specification-gaps).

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
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  mkdirSync(join(pkg, "node_modules"), { recursive: true });
  cpSync(join(repo, "package.json"), join(pkg, "package.json"));
  cpSync(join(repo, "lib"), join(pkg, "lib"), { recursive: true });
  // The packages of `dependencies`, as a clean install holds them and nothing else
  // (specs/markdown-tool.md#published-package); nothing outside this install writes into this
  // node_modules.
  for (const name of Object.keys(manifest.dependencies)) {
    symlinkSync(join(repo, "node_modules", name), join(pkg, "node_modules", name), "dir");
  }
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

/** The first message of a worker of the installed copy, started with `execArgv` empty. */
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
  const message = await firstMessage({});
  assert.equal(message.failure, undefined);
  assert.deepEqual(message.reply, {
    text: "",
    details: { kind: "outline", path: "a.md", revision: "" },
    isError: false,
  });
  assert.deepEqual(readdirSync(sharedTmp), [], "no cache outside a session");
  assert.equal(existsSync(join(pkg, "node_modules", ".cache")), false, "no cache in the install");
});

test("the runtime answers a call from a parent whose flags would stop a worker that inherits them", async () => {
  // specs/markdown-tool.md#parsing: the worker starts with `execArgv` empty, not the host's flags.
  // The driver runs from this checkout with `--input-type=module`, a flag that is legal for its
  // `--eval` input and stops a worker that inherits it before it loads anything. The session
  // directory is one of this test's own, so the worker's transform cache writes there, not into
  // the caller's session. The driver ends with its call's worker idle, which does not keep it from
  // exiting: `execFile` resolves only then.
  const driverSession = join(root, "driver-session");
  const driver = [
    'import { mkdtempSync, rmSync, writeFileSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    `const { markdownRuntime } = await import(${JSON.stringify(pathToFileURL(join(repo, "index.ts")).href)});`,
    "const runtime = markdownRuntime();",
    'const dir = mkdtempSync(join(tmpdir(), "flag-driver-"));',
    'writeFileSync(join(dir, "a.md"), "# A {#a}\\n\\nbody\\n");',
    'const result = await runtime.execute({ params: { action: "outline", path: "a.md" }, cwd: dir, signal: undefined });',
    "const first = result.content[0];",
    'const text = first !== undefined && first.type === "text" ? first.text : "";',
    "console.log(JSON.stringify({ isError: result.isError === true, text }));",
    "rmSync(dir, { recursive: true, force: true });",
  ].join("\n");
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "--eval", driver],
    { cwd: repo, env: { ...process.env, PI_DENT_SESSION_DIR: driverSession } },
  );
  const outcome = JSON.parse(stdout) as { isError: boolean; text: string };
  assert.equal(outcome.isError, false, outcome.text);
  assert.match(outcome.text, /A/);
  assert.notDeepEqual(
    readdirSync(join(driverSession, "tmp", "jiti")),
    [],
    "the transform cache is in the session's directory",
  );
});
