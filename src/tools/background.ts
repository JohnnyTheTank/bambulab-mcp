/**
 * Long waits that outlive the tool call, through the MCP Tasks extension: the client gets a task at
 * once, asks for its state now and then and reads the result when it is there. The extension is
 * experimental, so everything that touches it is in this file.
 */
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import {
  declaresTasksExtension,
  InMemoryTaskStore,
  TasksExtension,
} from "@modelcontextprotocol/server/ext/tasks";
import { toolError } from "./util.js";

/** How often clients should ask. */
const POLL_MS = 10_000;
/** A finished task stays readable this long, e.g. for a client on a computer that slept. */
const KEEP_RESULT_MS = 24 * 60 * 60_000;

export interface Job {
  /** Aborted when the client cancels the task or disconnects. */
  signal: AbortSignal;
  /** One line about how far it is, for clients that ask. */
  status: (message: string) => void;
}

export class Background {
  readonly #store = new InMemoryTaskStore();
  /** Goes into the server's `extensions`. */
  readonly extension = new TasksExtension(this.#store, { defaultPollIntervalMs: POLL_MS });

  /** Tasks live in this process: they end with the connection, and with them their connections to printers. */
  endWith(server: McpServer) {
    server.server.onclose = () => this.#store.close();
  }

  /** Whether the client that sent this request can follow a task. */
  available(ctx: ServerContext): boolean {
    return declaresTasksExtension(ctx);
  }

  /** Starts `work` as a task and returns the task. Only for requests where `available` is true. */
  async start(
    ctx: ServerContext,
    longestMs: number,
    work: (job: Job) => Promise<CallToolResult>,
  ): Promise<CallToolResult> {
    const task = await this.extension.create(ctx, { ttlMs: Math.round(longestMs) + KEEP_RESULT_MS });
    const handle = this.#store.handle(task.taskId);
    const job: Job = { signal: handle.signal, status: (message) => void handle.status(message) };
    // The first poll already has something to tell; a cancelled task ignores what comes afterwards.
    void work(job)
      .catch(toolError)
      .then((result) => handle.complete(result));
    return task;
  }
}
