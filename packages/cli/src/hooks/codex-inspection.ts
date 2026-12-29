import { CODEX_EVENTS, type HookEvent } from "./templates.ts";

interface CodexHook {
  readonly eventName: string;
  readonly sourcePath: string;
  readonly source: string;
  readonly command?: string;
  readonly enabled: boolean;
  readonly trustStatus: string;
}

export type CodexInspection =
  | { readonly ok: true; readonly hooks: readonly CodexHook[] }
  | { readonly ok: false; readonly detail: string };

function isHook(value: unknown): value is CodexHook {
  if (typeof value !== "object" || value === null) return false;
  const hook = value as Partial<CodexHook>;
  return typeof hook.eventName === "string" && typeof hook.sourcePath === "string" &&
    typeof hook.source === "string" && typeof hook.enabled === "boolean" &&
    typeof hook.trustStatus === "string";
}

export function codexProtocolEvent(event: HookEvent): string | undefined {
  const name = CODEX_EVENTS.get(event);
  return name === undefined ? undefined : name[0]!.toLowerCase() + name.slice(1);
}

/** Read the same hook inventory Codex uses for /hooks, without starting a thread. */
export async function inspectCodexHooks(cwd: string, env: NodeJS.ProcessEnv): Promise<CodexInspection> {
  const bin = Bun.which("codex", { PATH: env.PATH ?? "" });
  if (bin === null) return { ok: false, detail: "Codex CLI is not on PATH" };
  try {
    const proc = Bun.spawn([bin, "app-server", "--listen", "stdio://"], {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 4000,
      killSignal: "SIGKILL",
    });
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    async function send(message: object): Promise<void> {
      proc.stdin.write(JSON.stringify(message) + "\n");
      await proc.stdin.flush();
    }

    async function response(id: number): Promise<unknown> {
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end === -1) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Codex closed the connection");
          buffer += decoder.decode(chunk.value, { stream: true });
          if (buffer.length > 1024 * 1024) throw new Error("Codex response exceeds the size limit");
          continue;
        }
        const frame = JSON.parse(buffer.slice(0, end).replace(/^\uFEFF/, "")) as {
          id?: number;
          error?: unknown;
          result?: unknown;
        };
        buffer = buffer.slice(end + 1);
        if (frame.id !== id) continue;
        if (frame.error !== undefined || frame.result === undefined) throw new Error("Codex rejected the request");
        return frame.result;
      }
    }

    try {
      await send({
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "myc-doctor", version: "1" }, capabilities: { experimentalApi: true } },
      });
      await response(1);
      await send({ method: "initialized" });
      await send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
      const result = await response(2) as { data?: readonly { hooks?: unknown }[] };
      const hooks = result?.data?.[0]?.hooks;
      if (!Array.isArray(hooks) || !hooks.every(isHook)) throw new Error("Invalid Codex hook inventory");
      return { ok: true, hooks };
    } finally {
      proc.kill("SIGKILL");
      reader.releaseLock();
      await proc.exited;
    }
  } catch {
    return { ok: false, detail: "Codex app-server did not return a hook inventory; check Codex and /hooks" };
  }
}
