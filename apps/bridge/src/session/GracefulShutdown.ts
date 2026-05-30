export interface ShutdownTask {
  readonly name: string;
  run(): Promise<void> | void;
}

export interface ShutdownResult {
  readonly taskName: string;
  readonly ok: boolean;
  readonly error?: string;
}

export class GracefulShutdown {
  readonly #tasks: ShutdownTask[] = [];
  #started = false;

  public addTask(task: ShutdownTask): void {
    if (this.#started) {
      throw new Error("Cannot add shutdown tasks after shutdown has started");
    }
    this.#tasks.push(task);
  }

  public async run(): Promise<readonly ShutdownResult[]> {
    this.#started = true;
    const results: ShutdownResult[] = [];
    for (const task of [...this.#tasks].reverse()) {
      try {
        await task.run();
        results.push({ taskName: task.name, ok: true });
      } catch (error) {
        results.push({ taskName: task.name, ok: false, error: errorMessage(error) });
      }
    }
    return results;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
