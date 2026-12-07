import { spawn } from "node:child_process";
import { Socket } from "node:net";
import { durableActorEvent } from "@armada/core/contract/durable-agents";
import { DURABLE_ACTOR_PROTOCOL, type DurableActorEvent, durableActorHttpRoutes } from "@armada/core/durable-agents";
import { RequestRefused } from "./errors.ts";
import type { DurableActorDrainResult, DurableActorEventDeliveryResult, DurableActorHandler } from "./protocol.ts";

const { health: HEALTH, events: EVENTS, drain: DRAIN } = durableActorHttpRoutes;
const RESERVED = "/bin,/dev,/etc,/home/user,/lib,/lib64,/opt/armada,/proc,/run,/sbin,/sys,/usr".split(",");
const CONFIG_KEYS = new Set(["actorId", "entrypoint", "stateDir", "port", "controlUrl", "actorToken", "env"]);
const SECRET_ENV = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH/i;
const LOCAL_BIN = "/usr/local/bin";
const STARTUP_STDERR_BYTES = 1024;
const EXITED_BEFORE_READY = "durable_actor_exited_before_ready";
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isCleanStr = (v: unknown): v is string => typeof v === "string" && !v.includes("\0");
export const pathsOverlap = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
export interface DurableActorConfiguration {
  actorId: string;
  entrypoint: [string, ...string[]];
  stateDir: string;
  port: number;
  controlUrl: string;
  actorToken: string;
  env?: Record<string, string>;
}
export interface DurableActorIo {
  spawn?: (req: { command: string; args: string[]; cwd: string; env: Record<string, string> }) => {
    readonly exited: Promise<number | null>;
    readonly startupStderr?: { read(): Promise<string>; discard(): void };
    terminate(signal: "SIGTERM" | "SIGKILL"): void;
  };
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  clock?: { now(): number; after(ms: number, callback: () => void): () => void };
  redact?: (text: string) => string;
  baseEnv?: Record<string, string | undefined>;
  cwd?: string;
  healthTimeoutMs?: number;
  pollIntervalMs?: number;
}
const nativeClock: NonNullable<DurableActorIo["clock"]> = {
  now: () => performance.now(),
  after: (ms, cb) => {
    const t = setTimeout(cb, ms);
    return () => clearTimeout(t);
  },
};
const nativeSpawn: NonNullable<DurableActorIo["spawn"]> = (req) => {
  const child = spawn(req.command, req.args, {
    cwd: req.cwd,
    env: req.env,
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (child.stderr instanceof Socket) child.stderr.unref();
  let stderr: Buffer = Buffer.alloc(0);
  let truncated = false;
  const capture = (chunk: Buffer) => {
    truncated ||= stderr.length + chunk.length > STARTUP_STDERR_BYTES;
    stderr = Buffer.concat([stderr, chunk.subarray(-STARTUP_STDERR_BYTES)]).subarray(-STARTUP_STDERR_BYTES);
  };
  child.stderr.on("data", capture);
  const discard = () => {
    child.stderr.off("data", capture);
    child.stderr.resume();
    stderr = Buffer.alloc(0);
  };
  child.stderr.on("error", discard);
  const startupStderr = {
    async read() {
      if (!child.stderr.readableEnded) await new Promise<void>((done) => setImmediate(done));
      const firstCompleteLine = truncated ? stderr.indexOf("\n") + 1 : 0;
      const tail = truncated && !firstCompleteLine ? "" : stderr.subarray(firstCompleteLine).toString();
      discard();
      return tail;
    },
    discard,
  };
  const { promise: exited, resolve } = Promise.withResolvers<number | null>();
  child.once("exit", resolve);
  child.once("error", (error) => {
    const code = (error as NodeJS.ErrnoException).code;
    const safeCode = code && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "unknown";
    capture(Buffer.from(`\nspawn_error: ${safeCode}\n`));
    resolve(null);
  });
  const terminate = (sig: "SIGTERM" | "SIGKILL") => {
    try {
      child.pid ? process.kill(-child.pid, sig) : child.kill(sig);
    } catch {
      try {
        child.kill(sig);
      } catch {}
    }
  };
  return { exited, startupStderr, terminate };
};
export function parseDurableActorConfiguration(value: unknown) {
  const err = () => Error("invalid_durable_actor_configuration");
  if (!isObj(value) || Object.keys(value).some((k) => !CONFIG_KEYS.has(k))) throw err();
  const { actorId, entrypoint: ep, stateDir: dir, port, controlUrl, actorToken: tok, env } = value;
  const url = typeof controlUrl === "string" ? URL.parse(controlUrl) : null;
  if (!isCleanStr(actorId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(actorId)) throw err();
  if (!Array.isArray(ep) || !ep.length || !ep.every(isCleanStr) || !ep[0]!.trim()) throw err();
  if (!isCleanStr(dir) || dir.length > 4095 || !/^(?:\/[A-Za-z0-9._-]{1,255})+$/.test(dir)) throw err();
  if (/\/\.{1,2}(?:\/|$)/.test(dir) || RESERVED.some((m) => pathsOverlap(dir, m))) throw err();
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw err();
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw err();
  if (!isCleanStr(tok) || !tok) throw err();
  if (
    env !== undefined &&
    (!isObj(env) || Object.entries(env).some(([k, v]) => !k || /[\0=]/.test(k) || !isCleanStr(v)))
  )
    throw err();
  return {
    actorId,
    entrypoint: [ep[0]!, ...ep.slice(1)],
    stateDir: dir,
    port: port as number,
    controlUrl: controlUrl as string,
    actorToken: tok,
    ...(env ? { env: { ...(env as Record<string, string>) } } : {}),
  } satisfies DurableActorConfiguration;
}
export const durableActorSecrets = (c: DurableActorConfiguration) => [
  c.actorToken,
  ...Object.entries(c.env ?? {}).flatMap(([k, v]) => (v && SECRET_ENV.test(k) ? [v] : [])),
];
export const buildDurableActorEnv = (
  c: DurableActorConfiguration,
  base: Record<string, string | undefined> = process.env,
) => {
  const path = (c.env?.PATH ?? base.PATH) || `${LOCAL_BIN}:/usr/bin:/bin`;
  return {
    HOME: base.HOME ?? "/home/user",
    ...(c.env ?? {}),
    PATH: path.split(":").includes(LOCAL_BIN) ? path : `${LOCAL_BIN}:${path}`,
    ARMADA_ACTOR_ID: c.actorId,
    ARMADA_ACTOR_TOKEN: c.actorToken,
    ARMADA_STATE_DIR: c.stateDir,
    ARMADA_CONTROL_URL: c.controlUrl,
    ARMADA_ACTOR_PORT: String(c.port),
  };
};
export function validateDurableActorEvent(value: unknown) {
  const parsed = durableActorEvent.safeParse(value);
  if (!parsed.success) throw new RequestRefused("invalid_request");
  return parsed.data;
}
async function readError(res: Response, redact: (text: string) => string) {
  let raw = "";
  try {
    raw = (await res.text()).slice(0, 4096).trim();
    const b: unknown = raw ? JSON.parse(raw) : undefined;
    if (isObj(b) && typeof (b.error ?? b.message) === "string") raw = String(b.error ?? b.message).trim();
  } catch {}
  return redact(raw || `http_${res.status}`).slice(0, 256) || `http_${res.status}`;
}
export class DurableActorDriver implements DurableActorHandler {
  readonly protocol = DURABLE_ACTOR_PROTOCOL;
  readonly actorId: string;
  private readonly config: DurableActorConfiguration;
  private state: "idle" | "starting" | "ready" | "draining" | "closed" = "idle";
  private child: ReturnType<NonNullable<DurableActorIo["spawn"]>> | undefined;
  private exited = false;
  private inFlight = new Set<Promise<unknown>>();
  private draining: Promise<DurableActorDrainResult> | undefined;
  constructor(
    config: DurableActorConfiguration,
    private readonly io: DurableActorIo = {},
  ) {
    this.config = parseDurableActorConfiguration(config);
    this.actorId = this.config.actorId;
  }
  private redact(text: string) {
    const s = durableActorSecrets(this.config)
      .sort((a, b) => b.length - a.length)
      .reduce((o, v) => o.split(v).join("[REDACTED]"), text);
    return this.io.redact ? this.io.redact(s) : s;
  }
  isReady() {
    return this.state === "ready" && !this.exited;
  }
  async start(signal?: AbortSignal) {
    if (this.state !== "idle") throw Error("durable_actor_already_started");
    this.state = "starting";
    const [command, ...args] = this.config.entrypoint;
    const env = buildDurableActorEnv(this.config, this.io.baseEnv ?? process.env);
    this.child = (this.io.spawn ?? nativeSpawn)({ command, args, cwd: this.io.cwd ?? process.cwd(), env });
    void this.child.exited.then(() => {
      this.exited = true;
      if (this.state === "ready") this.state = "closed";
    });
    const clock = this.io.clock ?? nativeClock;
    const deadline = clock.now() + (this.io.healthTimeoutMs ?? 30_000);
    while (!signal?.aborted && !this.exited && clock.now() < deadline) {
      const p = await this.req(HEALTH, Math.min(2_000, deadline - clock.now()), undefined, signal);
      if (p.ok) {
        await p.res.body?.cancel().catch(() => {});
        if (p.res.ok && !this.exited) {
          this.state = "ready";
          this.child.startupStderr?.discard();
          return;
        }
      }
      const waitMs = Math.min(this.io.pollIntervalMs ?? 100, deadline - clock.now());
      if (signal?.aborted || this.exited || waitMs <= 0) break;
      await this.waitOrExit(waitMs, signal);
    }
    const err = this.exited
      ? EXITED_BEFORE_READY
      : signal?.aborted
        ? "durable_actor_start_aborted"
        : "durable_actor_health_timeout";
    if (err === EXITED_BEFORE_READY) {
      const tail = await this.child.startupStderr?.read();
      const detail = tail ? this.redact(tail).trim().replace(/\s+/g, " ").slice(0, STARTUP_STDERR_BYTES) : "";
      process.stderr.write(detail ? `${err}: ${JSON.stringify(detail)}\n` : `${err}\n`);
    } else {
      this.child.startupStderr?.discard();
    }
    await this.stopChild();
    this.state = "closed";
    throw Error(err);
  }
  async deliverEvent(event: DurableActorEvent, signal?: AbortSignal) {
    const fail = (error: string, httpStatus?: number) =>
      ({
        id: event.id,
        status: "failed",
        error,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      }) satisfies DurableActorEventDeliveryResult;
    if (this.state !== "ready" || this.exited)
      return fail(this.state === "draining" ? "actor_draining" : "actor_not_ready");
    const work = this.req(EVENTS, 60_000, JSON.stringify(event), signal).then(async (a) => {
      if (!a.ok)
        return fail(a.timedOut ? "actor_event_timeout" : a.aborted ? "actor_event_aborted" : "actor_unreachable");
      if (!a.res.ok) return fail(await readError(a.res, (t) => this.redact(t)), a.res.status);
      await a.res.body?.cancel().catch(() => {});
      return { id: event.id, status: "acked", httpStatus: a.res.status } satisfies DurableActorEventDeliveryResult;
    });
    this.inFlight.add(work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(work);
    }
  }
  drain(signal?: AbortSignal) {
    this.draining ??= (async () => {
      const live = Boolean(this.child) && !this.exited;
      this.state = "draining";
      if (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
      let res: DurableActorDrainResult = { drained: !live };
      if (this.child && !this.exited) {
        const a = await this.req(DRAIN, 10_000, undefined, signal);
        if (a.ok && a.res.ok) {
          await a.res.body?.cancel().catch(() => {});
          res = { drained: true, httpStatus: a.res.status };
        } else if (a.ok)
          res = { drained: false, httpStatus: a.res.status, error: await readError(a.res, (t) => this.redact(t)) };
        else res = { drained: false, error: a.timedOut ? "actor_drain_timeout" : "actor_drain_failed" };
      }
      await this.stopChild();
      this.state = "closed";
      return res;
    })();
    return this.draining;
  }
  close() {
    return this.drain().then(() => undefined);
  }
  private async stopChild() {
    if (!this.child) return;
    if (!this.exited) await this.waitOrExit(500);
    if (!this.exited) {
      this.child.terminate("SIGTERM");
      await this.waitOrExit(2_000);
    }
    if (!this.exited) {
      this.child.terminate("SIGKILL");
      await this.child.exited;
    }
  }
  private waitOrExit(ms: number, signal?: AbortSignal) {
    if (this.exited || signal?.aborted) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    const done = () => {
      cancel();
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const cancel = (this.io.clock ?? nativeClock).after(ms, done);
    signal?.addEventListener("abort", done, { once: true });
    void this.child?.exited.then(done);
    return promise;
  }
  private async req(route: { method: string; path: string }, timeoutMs: number, body?: string, parent?: AbortSignal) {
    const ctrl = new AbortController();
    let timedOut = false;
    const cancel = (this.io.clock ?? nativeClock).after(timeoutMs, () => {
      timedOut = true;
      ctrl.abort(Error("durable_actor_request_timeout"));
    });
    try {
      const res = await (this.io.fetch ?? fetch)(`http://127.0.0.1:${this.config.port}${route.path}`, {
        method: route.method,
        ...(body !== undefined ? { headers: { "content-type": "application/json" }, body } : {}),
        redirect: "error",
        signal: parent ? AbortSignal.any([parent, ctrl.signal]) : ctrl.signal,
      });
      return { ok: true as const, res };
    } catch {
      return { ok: false as const, timedOut, aborted: Boolean(parent?.aborted) };
    } finally {
      cancel();
    }
  }
}
