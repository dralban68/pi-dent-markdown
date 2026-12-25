import type { Worker } from "node:worker_threads";

/**
 * The worker threads this process starts, as Node's `worker` process event reports them: what a
 * test of specs/markdown-tool.md#parsing counts to tell a call that started a worker from one that
 * ran on the idle worker, and waits on to see a worker terminated.
 */
export interface WorkerWatch {
  /** How many workers the process has started since the watch began. */
  started(): number;
  /** The started workers that have not exited. */
  alive(): Worker[];
  /** Resolves once at most `count` started workers have not exited. */
  aliveAtMost(count: number): Promise<void>;
}

/** Watch the workers the process starts from now on. */
export function watchWorkers(): WorkerWatch {
  const workers: Worker[] = [];
  const exited = new Set<Worker>();
  let waiting: (() => void)[] = [];
  process.on("worker", (worker: Worker) => {
    workers.push(worker);
    worker.once("exit", () => {
      exited.add(worker);
      const settled = waiting;
      waiting = [];
      for (const check of settled) check();
    });
  });
  const alive = (): Worker[] => workers.filter((worker) => !exited.has(worker));
  return {
    started: () => workers.length,
    alive,
    aliveAtMost: (count) =>
      new Promise<void>((resolve) => {
        const check = (): void => {
          if (alive().length <= count) resolve();
          else waiting.push(check);
        };
        check();
      }),
  };
}
