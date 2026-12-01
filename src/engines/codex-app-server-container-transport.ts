import type { AnalysisContainerSession } from "../analysis-container.js";
import type { CodexAppServerTransport } from "./codex-app-server-client.js";
import type { JsonValue } from "./contract.js";

export class CodexAppServerContainerTransport implements CodexAppServerTransport {
  readonly #session: AnalysisContainerSession;
  readonly messages: AsyncIterable<unknown>;

  constructor(session: AnalysisContainerSession) {
    this.#session = session;
    this.messages = this.#readMessages();
  }

  async *#readMessages(): AsyncIterable<unknown> {
    for await (const line of this.#session.lines) {
      if (line.trim().length === 0) continue;
      try {
        yield JSON.parse(line);
      } catch {
        throw new Error("Codex app-server emitted invalid JSONL");
      }
    }
  }

  send(message: JsonValue): void {
    this.#session.send(JSON.stringify(message));
  }

  stop(): void {
    this.#session.stop();
  }
}
