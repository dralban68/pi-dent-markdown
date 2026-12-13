// The worker's entry (specs/markdown-tool.md#parsing): plain JavaScript, since a worker gets plain
// Node, which does not strip TypeScript types under node_modules, and `execArgv` hooks are not
// known to work under a host such as Electron. It loads the TypeScript worker module through jiti,
// as the host loads the extension; `markdown-worker.ts` handles the messages.
import { join } from "node:path";
import { createJiti } from "jiti";

// The transform cache lives in the session's own tmp folder, and there is none without a session
// (specs/markdown-tool.md#parsing). moduleCache: false, as pi's extension loader sets it, keeps the
// worker's modules out of Node's require cache.
const sessionDir = process.env.PI_DENT_SESSION_DIR;
const fsCache = sessionDir ? join(sessionDir, "tmp", "jiti") : false;
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache });
await jiti.import("./markdown-worker.ts");
