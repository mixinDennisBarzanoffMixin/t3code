// @effect-diagnostics globalTimers:off -- CDP callbacks run outside the Effect runtime.
import type { CDPSession } from "playwright-core";
import { ServerBrowserOperationError } from "./ServerBrowserPage.ts";

export class DebugBrowser {
  title = "";
  private readonly stopped = new Set<CDPSession>();
  private controller = new AbortController();
  private checking: Promise<unknown> | undefined;

  readonly endpoint: string;

  constructor(endpoint: string) {
    this.endpoint = endpoint;
  }

  get paused() {
    return this.stopped.size > 0;
  }

  get signal() {
    return this.controller.signal;
  }

  async watch(session: CDPSession) {
    session.on("Debugger.paused", () => {
      this.stopped.add(session);
      this.controller.abort(
        new ServerBrowserOperationError({
          tag: "PreviewAutomationExecutionError",
          message:
            "Debug browser is paused in the IDE. Inspect or resume it there; the browser action may already have happened.",
        }),
      );
    });
    session.on("Debugger.resumed", () => this.resumed(session));
    session.on("close", () => this.resumed(session));
    await session.send("Debugger.enable");
  }

  private resumed(session: CDPSession) {
    this.stopped.delete(session);
    if (!this.paused && this.controller.signal.aborted) this.controller = new AbortController();
  }

  /**
   * A page stays paused while any client has its debugger on, so a pause outlives the IDE that made
   * it: ours holds it. Turning ours off and on again lets such a page run; while the IDE is still
   * there the page stays paused and Chromium tells us so again.
   */
  async recheck() {
    this.checking ??= Promise.all(
      [...this.stopped].map(async (session) => {
        await session.send("Debugger.disable");
        this.resumed(session);
        await session.send("Debugger.enable");
      }),
    ).finally(() => {
      this.checking = undefined;
    });
    await this.checking;
  }

  async run<A>(operation: () => Promise<A>): Promise<A> {
    if (this.paused) await this.recheck();
    const signal = this.signal;
    signal.throwIfAborted();
    let abort: () => void = () => {};
    const paused = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([operation(), paused]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
}
