import type { RuntimeOperatorDiagnostic } from "../../core/src/runtime-operator-diagnostic.ts";
import type { RuntimeHarnessFailureStage, RuntimeStartupFailure } from "../../core/src/runtime-startup-failure.ts";
import { type IngestClient, MAX_COMMAND_RESPONSE_BYTES, PROTOCOL_VERSION, type RunnerRequest } from "./protocol.ts";

const MAX_FRAME = 1048576;
const ENROL_TIMEOUT_MS = 25000;
export class RuntimeChannelRevoked extends Error {
  constructor() {
    super("runtime_channel_revoked");
  }
}
interface RuntimeSession {
  sandboxId: string;
  epoch: string;
  runtimeToken: string;
}
interface RuntimeEnrolment extends RuntimeSession {
  relayDisabled?: true;
  configuration: Record<string, unknown>;
}
interface Socket extends EventTarget {
  send(data: string): void;
  terminate(): void;
}
export interface DialoutIo {
  fetch(url: URL, options: RequestInit): Promise<Response>;
  socket(url: URL, headers: Record<string, string>): Socket;
  after(ms: number, callback: () => void): () => void;
  every(ms: number, callback: () => void): () => void;
  now?: () => number;
  random?: () => number;
}
const nativeIo: DialoutIo = {
  fetch: (url, options) => fetch(url, options),
  socket: (url, headers) => new WebSocket(url, { headers }),
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
  every(ms, callback) {
    const timer = setInterval(callback, ms);
    return () => clearInterval(timer);
  },
  now: () => performance.now(),
};
function origin(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw Error("invalid_runtime_origin");
  return url;
}
async function json(response: Response, limit = MAX_COMMAND_RESPONSE_BYTES): Promise<unknown> {
  if (!response.body) throw Error("invalid_runtime_response");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw Error("runtime_response_too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Error("invalid_runtime_response");
  }
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validSession(value: unknown): value is RuntimeSession {
  return (
    object(value) &&
    typeof value.sandboxId === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value.sandboxId) &&
    typeof value.epoch === "string" &&
    /^[1-9][0-9]{0,18}$/.test(value.epoch) &&
    typeof value.runtimeToken === "string" &&
    /^armada_runtime_[a-f0-9]{64}$/.test(value.runtimeToken)
  );
}

/** A lost response is deliberately NOT retried: a new trusted issuance is required. */
export async function enrolRuntime(
  input: { serverUrl: string; enrolmentToken: string },
  io: DialoutIo = nativeIo,
): Promise<RuntimeEnrolment> {
  if (Object.keys(input).some((key) => !["serverUrl", "enrolmentToken"].includes(key)))
    throw Error("invalid_runtime_enrolment");
  const server = origin(input.serverUrl);
  if (!/^armada_enrol_[a-f0-9]{64}$/.test(input.enrolmentToken)) throw Error("invalid_runtime_enrolment");
  const now = () => (io.now ? io.now() : performance.now());
  const expiresAt = now() + ENROL_TIMEOUT_MS;
  const deadline = new AbortController();
  const timeout = () => new DOMException("runtime_enrolment_timeout", "TimeoutError");
  let response: Response | undefined;
  let reader: { cancel(reason?: unknown): Promise<void> } | undefined;
  let cancelled = false;
  const cancelOnce = (reason?: unknown) => {
    if (cancelled) return;
    const target = reader ?? response?.body;
    if (!target) return;
    cancelled = true;
    void target.cancel(reason).catch(() => {});
  };
  const checkDeadline = () => {
    if (!deadline.signal.aborted && now() >= expiresAt) deadline.abort(timeout());
    if (deadline.signal.aborted) {
      cancelOnce(deadline.signal.reason);
      throw deadline.signal.reason;
    }
  };
  let rejectAbort = (_reason: unknown) => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => {
    cancelOnce(deadline.signal.reason);
    rejectAbort(deadline.signal.reason);
  };
  deadline.signal.addEventListener("abort", onAbort, { once: true });
  const stopDeadline = io.after(ENROL_TIMEOUT_MS, () => deadline.abort(timeout()));
  const exchange = (async () => {
    response = await io.fetch(new URL("/api/runtime/enrol", server), {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal: deadline.signal,
      headers: {
        authorization: `Bearer ${input.enrolmentToken}`,
        "x-armada-runtime-protocol": String(PROTOCOL_VERSION),
      },
    });
    checkDeadline();
    if (response.status !== 200) {
      cancelOnce();
      throw Error(response.status === 409 ? "runtime_protocol_unsupported" : "runtime_enrolment_failed");
    }
    if (!response.body) throw Error("invalid_runtime_response");
    const bodyReader = response.body.getReader();
    reader = bodyReader;
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await bodyReader.read();
        checkDeadline();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_FRAME * 2) {
          cancelOnce();
          throw Error("runtime_response_too_large");
        }
        chunks.push(value);
      }
    } finally {
      bodyReader.releaseLock();
      reader = undefined;
    }
    response = undefined;
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw Error("invalid_runtime_response");
    }
    if (!validSession(body) || !object(body) || !object(body.configuration)) throw Error("invalid_runtime_enrolment");
    checkDeadline();
    const enrolled: RuntimeEnrolment = {
      sandboxId: body.sandboxId,
      epoch: body.epoch,
      runtimeToken: body.runtimeToken,
      configuration: body.configuration,
      ...(body.relayDisabled === true ? { relayDisabled: true } : {}),
    };
    return enrolled;
  })();
  try {
    return await Promise.race([exchange, aborted]);
  } finally {
    stopDeadline();
    deadline.signal.removeEventListener("abort", onAbort);
  }
}

/** One immutable epoch per process. Durable command replay and event ACKs belong to Runner/Journal. */
export class RuntimeDialout implements IngestClient {
  private readonly server: URL;
  private readonly fenced = new AbortController();
  private pending: { epoch: string; requestId: string; status: number; body: unknown } | undefined;
  constructor(
    serverUrl: string,
    private readonly session: RuntimeSession,
    private readonly io: DialoutIo = nativeIo,
  ) {
    this.server = origin(serverUrl);
    if (!validSession(session)) throw Error("invalid_runtime_session");
    this.session = { ...session };
  }
  private revoke(): never {
    const error = new RuntimeChannelRevoked();
    this.fenced.abort(error);
    throw error;
  }
  private headers() {
    return {
      authorization: `Bearer ${this.session.runtimeToken}`,
      "x-armada-runtime-epoch": this.session.epoch,
      "content-type": "application/json",
    };
  }
  private epoch(value: unknown) {
    if (value !== this.session.epoch) this.revoke();
  }
  private async post(path: string, body: unknown, signal?: AbortSignal, timeout = 25000): Promise<unknown> {
    const signals = [this.fenced.signal, AbortSignal.timeout(timeout), ...(signal ? [signal] : [])];
    const response = await this.io.fetch(new URL(`/api/runtime/${path}`, this.server), {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
    if (response.status === 401 || response.status === 403) this.revoke();
    if (response.status !== 200) throw Error("runtime_channel_unavailable");
    return json(response);
  }
  async append(batch: Parameters<IngestClient["append"]>[0]): ReturnType<IngestClient["append"]> {
    if (batch.sandboxId !== this.session.sandboxId || batch.generation !== this.session.epoch) this.revoke();
    return (await this.post("events", batch)) as Awaited<ReturnType<IngestClient["append"]>>;
  }
  async progress(
    stage: "enrolled" | "harness_started" | "runtime_failed" | RuntimeHarnessFailureStage,
    reason?: RuntimeStartupFailure,
    diagnostic?: RuntimeOperatorDiagnostic,
    commandId?: string,
  ) {
    // Best effort and bounded independently of command delivery.
    await this.post(
      "progress",
      {
        stage,
        ...(reason ? { reason } : {}),
        ...(diagnostic ? { diagnostic } : {}),
        ...(commandId ? { commandId } : {}),
      },
      undefined,
      3000,
    );
  }
  async publishNativeAuth(nativeAuth: { authJson: string; expectedRevision: number }) {
    return (await this.post("events", {
      sandboxId: this.session.sandboxId,
      generation: this.session.epoch,
      events: [],
      nativeAuth,
    })) as { authRevision: number; committed: boolean };
  }
  async modelAccess(previousRevision?: number): Promise<RuntimeModelAccess> {
    if (previousRevision !== undefined && (!Number.isSafeInteger(previousRevision) || previousRevision < 0))
      throw Error("invalid_runtime_model_revision");
    const value = await this.post("model-access", previousRevision === undefined ? {} : { previousRevision });
    if (!object(value)) throw Error("invalid_runtime_model_access");
    this.epoch(value.epoch);
    const access = value.access;
    if (
      !object(access) ||
      typeof access.accessToken !== "string" ||
      !access.accessToken ||
      typeof access.chatgptAccountId !== "string" ||
      !access.chatgptAccountId ||
      (access.chatgptPlanType !== null && typeof access.chatgptPlanType !== "string") ||
      !Number.isSafeInteger(access.revision) ||
      (access.revision as number) < 0
    )
      throw Error("invalid_runtime_model_access");
    return {
      accessToken: access.accessToken,
      chatgptAccountId: access.chatgptAccountId,
      chatgptPlanType: access.chatgptPlanType,
      revision: access.revision as number,
    };
  }
  private command(value: unknown): RunnerRequest {
    if (
      !object(value) ||
      value.version !== 1 ||
      value.sandboxId !== this.session.sandboxId ||
      typeof value.requestId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(value.requestId) ||
      typeof value.op !== "string"
    )
      throw Error("invalid_runtime_command");
    return value as unknown as RunnerRequest;
  }
  private async acknowledge(signal: AbortSignal) {
    if (!this.pending) return;
    const pending = this.pending;
    const ack = await this.post("results", pending, signal);
    if (!object(ack)) throw Error("invalid_runtime_result_ack");
    this.epoch(ack.epoch);
    if (ack.requestId !== pending.requestId) throw Error("invalid_runtime_result_ack");
    this.pending = undefined;
  }
  private async execute(
    request: RunnerRequest,
    handle: (request: RunnerRequest) => Promise<Response>,
    signal: AbortSignal,
  ) {
    const response = await handle(request);
    let body: unknown;
    let status = response.status;
    try {
      body = await json(response);
    } catch {
      status = 409;
      body = { error: "runtime_result_unavailable" };
    }
    this.pending = { epoch: this.session.epoch, requestId: request.requestId, status, body };
    await this.acknowledge(signal);
  }
  private async wait(ms: number, signal: AbortSignal) {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        cancel();
        signal.removeEventListener("abort", done);
        resolve();
      };
      const cancel = this.io.after(ms, done);
      signal.addEventListener("abort", done, { once: true });
    });
  }
  private async websocket(
    handle: (request: RunnerRequest) => Promise<Response>,
    signal: AbortSignal,
    healthy: () => void,
  ) {
    const url = new URL("/api/runtime/channel", this.server);
    url.protocol = "wss:";
    const socket = this.io.socket(url, this.headers());
    let tail = Promise.resolve();
    let closed = false,
      queued = 0,
      awaitingPong = false;
    let stopHeartbeat = () => {};
    let finish: (error?: Error) => void = () => {};
    const done = new Promise<void>((resolve, reject) => {
      finish = (error) => {
        if (closed) return;
        closed = true;
        error ? reject(error) : resolve();
      };
    });
    // A rejection may arrive while an accepted command is still completing.
    void done.catch(() => {});
    const stopConnect = this.io.after(8000, () => finish(Error("runtime_socket_unavailable")));
    const onOpen = () => {
      stopConnect();
      try {
        socket.send(JSON.stringify({ type: "ready", epoch: this.session.epoch }));
      } catch {
        finish(Error("runtime_socket_unavailable"));
        return;
      }
      stopHeartbeat = this.io.every(20000, () => {
        if (awaitingPong) {
          finish(Error("runtime_socket_unavailable"));
          return;
        }
        awaitingPong = true;
        try {
          socket.send(JSON.stringify({ type: "ping", epoch: this.session.epoch }));
        } catch {
          finish(Error("runtime_socket_unavailable"));
        }
      });
    };
    const onMessage = (event: Event) => {
      try {
        const data: unknown = (event as MessageEvent).data;
        if (typeof data !== "string" || Buffer.byteLength(data) > MAX_FRAME) throw Error("invalid_runtime_frame");
        const frame: unknown = JSON.parse(data);
        if (!object(frame)) throw Error("invalid_runtime_frame");
        this.epoch(frame.epoch);
        if (frame.type === "pong") {
          awaitingPong = false;
          healthy();
          return;
        }
        if (frame.type !== "command" || queued >= 16) throw Error("invalid_runtime_frame");
        const request = this.command(frame.request);
        queued++;
        tail = tail
          .then(async () => {
            if (!closed) await this.execute(request, handle, signal);
          })
          .catch((error) => finish(error))
          .finally(() => {
            queued--;
          });
      } catch (error) {
        finish(error instanceof RuntimeChannelRevoked ? error : Error("invalid_runtime_frame"));
      }
    };
    const onClose = (event: Event) => {
      if ([4401, 4403].includes((event as CloseEvent).code)) {
        try {
          this.revoke();
        } catch (error) {
          finish(error as Error);
        }
      } else finish(Error("runtime_socket_unavailable"));
    };
    const onError = () => finish(Error("runtime_socket_unavailable"));
    const onAbort = () => finish();
    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await done;
    } finally {
      closed = true;
      stopConnect();
      stopHeartbeat();
      signal.removeEventListener("abort", onAbort);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("error", onError);
      socket.terminate();
      await tail;
    }
  }
  async run(
    handle: (request: RunnerRequest) => Promise<Response>,
    stop: AbortSignal,
    shutdown: () => Promise<void> = async () => {},
  ): Promise<void> {
    const signal = AbortSignal.any([stop, this.fenced.signal]);
    let closing: Promise<void> | undefined;
    const onAbort = () => {
      // Initiate native teardown BEFORE awaiting any in-flight command/tail.
      // Resume/steer may only settle once their driver has been closed.
      if (!closing) {
        try {
          closing = shutdown();
        } catch {
          closing = Promise.reject(Error("runtime_shutdown_failed"));
        }
        void closing.catch(() => {});
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      let failures = 0;
      while (!signal.aborted) {
        try {
          await this.websocket(handle, signal, () => {
            failures = 0;
          });
        } catch {
          /* Poll over HTTPS, then dial again. */
        }
        if (signal.aborted) break;
        const ceiling = Math.min(300000, 5000 * 2 ** failures++);
        await this.poll(handle, signal, Math.round((ceiling * (1 + (this.io.random ?? Math.random)())) / 2));
      }
      if (this.fenced.signal.aborted) throw new RuntimeChannelRevoked();
    } finally {
      signal.removeEventListener("abort", onAbort);
      await closing;
    }
  }
  private async poll(handle: (request: RunnerRequest) => Promise<Response>, signal: AbortSignal, redialMs: number) {
    const redial = new AbortController();
    const polling = AbortSignal.any([signal, redial.signal]);
    const stopRedial = this.io.after(redialMs, () => redial.abort());
    let checking = false;
    const stopLease = this.io.every(20000, () => {
      if (checking || signal.aborted) return;
      checking = true;
      // Polling pauses while a native RPC is in flight; keep the epoch check
      // independent so revocation can abort/close that RPC's driver promptly.
      void this.post("session", {}, signal, 8000)
        .then((body) => {
          if (!object(body) || body.sandboxId !== this.session.sandboxId) this.revoke();
          this.epoch(body.epoch);
        })
        .catch(() => {
          /* Transient connectivity errors retry on the next heartbeat. */
        })
        .finally(() => {
          checking = false;
        });
    });
    let backoff = 1000;
    const now = () => (this.io.now ? this.io.now() : performance.now());
    try {
      while (!signal.aborted) {
        try {
          await this.acknowledge(signal);
          if (redial.signal.aborted) return;
          const startedAt = now();
          const body = await this.post("poll", { epoch: this.session.epoch }, polling);
          if (!object(body)) throw Error("invalid_runtime_poll");
          this.epoch(body.epoch);
          if (body.command !== null) await this.execute(this.command(body.command), handle, signal);
          else if (now() - startedAt < 500) await this.wait(1000, polling); // Also bound a server that returns idle polls immediately.
          backoff = 1000;
        } catch {
          if (!signal.aborted) await this.wait(backoff, this.pending ? signal : polling);
          backoff = Math.min(backoff * 2, 10000);
        }
      }
    } finally {
      stopRedial();
      stopLease();
    }
  }
}

interface RuntimeModelAccess {
  accessToken: string;
  chatgptAccountId: string;
  chatgptPlanType: string | null;
  revision: number;
}

/** Native driver callback: register access-only material before exposing it to a child. */
export function runtimeSubscriptionAccess(
  channel: Pick<RuntimeDialout, "modelAccess">,
  register: (values: string[]) => void,
) {
  const revisions = new Map<string, number>();
  return async (refresh: boolean, previousAccessToken?: string) => {
    const access = await channel.modelAccess(
      refresh && previousAccessToken ? revisions.get(previousAccessToken) : undefined,
    );
    register([access.accessToken]);
    revisions.set(access.accessToken, access.revision);
    return {
      accessToken: access.accessToken,
      chatgptAccountId: access.chatgptAccountId,
      chatgptPlanType: access.chatgptPlanType,
    };
  };
}
