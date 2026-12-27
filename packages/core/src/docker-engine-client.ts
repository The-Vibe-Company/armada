import { request } from "node:http";

export class DockerEngineError extends Error {
  constructor(readonly status: number) {
    super(`Docker Engine HTTP ${status}`);
  }
}

type Attach = (unix: string, path: string, stdin: string | undefined, signal: AbortSignal) => Promise<string>;

const attachExec: Attach = (unix, path, stdin, signal) =>
  new Promise((resolve, reject) => {
    const body = '{"Detach":false,"Tty":false}';
    const req = request({
      socketPath: unix,
      path,
      method: "POST",
      headers: {
        Connection: "Upgrade",
        Upgrade: "tcp",
        "Content-Type": "application/json",
        "Content-Length": body.length,
      },
      signal,
    });
    req.on("error", reject);
    req.on("response", (res) => {
      res.destroy();
      reject(new DockerEngineError(res.statusCode ?? 0));
    });
    req.on("upgrade", (_, socket, head) => {
      const abort = () => socket.destroy(new Error("Docker exec timed out"));
      signal.addEventListener("abort", abort, { once: true });
      void (async () => {
        try {
          if (signal.aborted) throw Error("Docker exec timed out");
          socket.end(stdin ?? "");
          const frames = socket.iterator();
          if (head.length) socket.unshift(head);
          const header = Buffer.alloc(8);
          const stdout = Buffer.alloc(4096);
          let headerBytes = 0;
          let remaining = 0;
          let written = 0;
          for await (const chunk of frames as AsyncIterable<Buffer>) {
            let offset = 0;
            while (offset < chunk.length) {
              if (!remaining) {
                const size = Math.min(8 - headerBytes, chunk.length - offset);
                chunk.copy(header, headerBytes, offset, offset + size);
                offset += size;
                headerBytes += size;
                if (headerBytes < 8) continue;
                headerBytes = 0;
                if (header[0] !== 1 && header[0] !== 2) throw Error("Invalid Docker exec stream");
                remaining = header.readUInt32BE(4);
              }
              const size = Math.min(remaining, chunk.length - offset);
              if (header[0] === 1 && written < stdout.length)
                written += chunk.copy(stdout, written, offset, offset + Math.min(size, stdout.length - written));
              offset += size;
              remaining -= size;
            }
          }
          if (headerBytes || remaining) throw Error("Incomplete Docker exec stream");
          resolve(stdout.toString("utf8", 0, written));
        } catch (error) {
          reject(error);
        } finally {
          signal.removeEventListener("abort", abort);
          socket.destroy();
        }
      })();
    });
    req.end(body);
  });

export const dockerContainerPath = (id: string) => `/containers/${encodeURIComponent(id)}`;

export function createDockerEngineClient(
  endpoint: string,
  transport: { fetch?: (url: string, init: RequestInit & { unix: string }) => Promise<Response>; attach?: Attach } = {},
) {
  const unix = endpoint.slice("unix://".length);
  if (!endpoint.startsWith("unix:///") || unix.length < 2 || unix.includes("\0") || /[\r\n]/.test(unix))
    throw Error("Docker requires an absolute Unix socket");
  async function send(path: string, init?: RequestInit, allowUnchanged = false) {
    if (!path.startsWith("/") || path.startsWith("//")) throw Error("Invalid Docker Engine path");
    const response = await (transport.fetch ?? fetch)(`http://localhost${path}`, {
      ...init,
      unix,
      redirect: "error",
      signal: init?.signal ?? AbortSignal.timeout(30_000),
    });
    if (response.ok || (allowUnchanged && response.status === 304)) return response;
    await response.body?.cancel();
    throw new DockerEngineError(response.status);
  }
  const post = (body?: object) =>
    ({
      method: "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    }) satisfies RequestInit;
  async function json<T>(path: string, init?: RequestInit) {
    return (await send(path, init)).json() as Promise<T>;
  }
  async function mutate(path: string, init: RequestInit, allowUnchanged = false) {
    const response = await send(path, init, allowUnchanged);
    await response.body?.cancel();
  }
  return {
    json,
    async inspect<T>(path: string) {
      try {
        const row = await json<T>(path);
        if (row === null) throw Error("Invalid Docker Engine inspection");
        return row;
      } catch (error) {
        if (error instanceof DockerEngineError && error.status === 404) return null;
        throw error;
      }
    },
    post: (path: string, body?: object, allowUnchanged?: boolean) => mutate(path, post(body), allowUnchanged),
    remove: (path: string) => mutate(path, { method: "DELETE" }),
    archive(id: string, chunks: Iterable<Uint8Array>, directory = "/home") {
      const source = chunks[Symbol.iterator]();
      const path = `${dockerContainerPath(id)}/archive?path=${encodeURIComponent(directory)}`;
      return mutate(`${path}&copyUIDGID=1&noOverwriteDirNonDir=1`, {
        method: "PUT",
        headers: { "Content-Type": "application/x-tar" },
        body: new ReadableStream({
          pull(controller) {
            const next = source.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel: () => {
            source.return?.();
          },
        }),
      });
    },
    async exec(id: string, cmd: readonly string[], beforeStart: () => void, stdin?: string, workingDir?: string) {
      const created = await json<{ Id: string }>(
        `${dockerContainerPath(id)}/exec`,
        post({
          Cmd: cmd,
          User: "1000:1000",
          WorkingDir: workingDir,
          AttachStdin: stdin !== undefined,
          AttachStdout: true,
          AttachStderr: true,
        }),
      );
      if (!/^[a-f0-9]{64}$/.test(created.Id)) throw Error("Invalid Docker exec ID");
      const exec = `/exec/${created.Id}`;
      beforeStart();
      const stdout = await (transport.attach ?? attachExec)(unix, `${exec}/start`, stdin, AbortSignal.timeout(30_000));
      const state = await json<{ Running: boolean; ExitCode: number }>(`${exec}/json`);
      if (state.Running !== false || state.ExitCode !== 0) throw Error("Docker exec failed");
      return stdout;
    },
  };
}

export type DockerEngineClient = ReturnType<typeof createDockerEngineClient>;
