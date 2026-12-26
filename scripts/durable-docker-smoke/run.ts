import { isIPv4 } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { type AuthIo, productionAuthIo } from "../../packages/cli/src/auth-commands.ts";
import { type Io, run } from "../../packages/cli/src/run.ts";
import {
  type ArchiveDurableAgentResponse,
  type DurableAgent,
  durableAgentOperations as ops,
  type EnqueueDurableAgentEventResponse as Receipt,
} from "../../packages/core/src/contract/durable-agents.ts";
import type { DockerSnapshotRecord } from "../../packages/core/src/docker-api.ts";
import { capabilities } from "../../packages/core/src/machine-capabilities.ts";
import type { LaunchTemplate, TemplateDefinition } from "../../packages/core/src/templates.ts";

function check(value: unknown, detail?: string): asserts value {
  if (value) return;
  if (detail) console.error(`FAIL ${detail}`);
  throw new Error("Smoke assertion failed");
}

const uuid = ops.get.input.path.id;
export function configuration(env: NodeJS.ProcessEnv) {
  const address = env.DURABLE_SMOKE_URL,
    token = env.DURABLE_SMOKE_TOKEN;
  const org = uuid.parse(env.DURABLE_SMOKE_ORG).toLowerCase();
  const templateId = uuid.parse(env.DURABLE_SMOKE_TEMPLATE).toLowerCase();
  const cross = env.DURABLE_SMOKE_CROSS_HOST,
    pause = env.DURABLE_SMOKE_PAUSE;
  check(address && token && !/\s/.test(token) && env.NODE_TLS_REJECT_UNAUTHORIZED !== "0");
  check(!env.BUN_CONFIG_VERBOSE_FETCH);
  const { hostname, protocol, origin } = new URL(address);
  check(protocol === "https:" && address.replace(/\/$/, "").replace(/:443$/, "") === origin);
  const privateIp = isIPv4(hostname) && /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(hostname);
  check(hostname === "localhost" || hostname === "[::1]" || privateIp);
  check([cross, pause].every((value) => value === undefined || value === "1"));
  return { origin, token, org, templateId, cross: cross === "1", pause: pause === "1" };
}

async function checkpoint(signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve) => {
    const keepAlive = new MessageChannel();
    keepAlive.port1.ref();
    const resume = () => {
      keepAlive.port1.close();
      keepAlive.port2.close();
      signal.removeEventListener("abort", resume);
      process.off("SIGUSR2", resume);
      process.stdin.off("data", resume).pause();
      resolve();
    };
    signal.addEventListener("abort", resume);
    process.on("SIGUSR2", resume);
    process.stdin.once("data", resume);
    console.log("PAUSED Both agents asleep. Restart the isolated services, then press Enter or send SIGUSR2.");
  });
}

async function both<T>(left: Promise<T>, right: Promise<T>) {
  const [a, b] = await Promise.allSettled([left, right]);
  check(a.status === "fulfilled" && b.status === "fulfilled");
  return [a.value, b.value] as const;
}

class Conflict extends Error {}

export async function confirmedId(response: Response, body: Record<string, unknown>, org: string) {
  const { status } = response;
  if (status >= 400 && status < 500 && status !== 408) return;
  check(status === ops.create.successStatus);
  const agent = ops.create.output.parse(await response.clone().json());
  check(agent.orgId === org && agent.status === "sleeping" && agent.generation === 0 && !agent.activeSandboxId);
  check(agent.lastEventAt === null && agent.externalRef === body.externalRef);
  check(agent.templateId === (body.templateId ?? null) && agent.goldenId === (body.goldenId ?? null));
  check(agent.templateRevision === (body.templateRevision ?? null) && (agent.templateId || agent.goldenId));
  check(Object.entries(body).every(([k, v]) => isDeepStrictEqual(agent[k as keyof DurableAgent], v)));
  return agent.id;
}

export async function smoke(env: NodeJS.ProcessEnv, sleep = wait) {
  const { origin, token, templateId, org, pause, cross } = configuration(env);
  check(capabilities("docker").durableVolume, "Docker durable volumes disabled in this checkout");
  const stop = new AbortController();
  const interrupt = () => stop.abort();

  async function until(done: () => Promise<boolean>) {
    const deadline = performance.now() + 180_000;
    while (!(await done())) {
      check(performance.now() < deadline, "Polling deadline reached");
      await sleep(1000, undefined, { signal: stop.signal });
    }
  }

  const ids = new Set<string>();
  const endpoint = (suffix = "") => `${origin}${ops.create.route.path}${suffix}?org=${org}`;
  let unresolved: string | undefined;
  const request: AuthIo["fetch"] = async (input, init) => {
    if (init?.method !== "POST" || String(input) !== endpoint()) return fetch(input, init);
    const body = JSON.parse(String(init.body));
    unresolved = body.externalRef;
    const response = await fetch(input, init);
    const id = await confirmedId(response, body, org);
    if (id) ids.add(id);
    unresolved = undefined;
    return response;
  };

  async function cli<T = DurableAgent>(args: string[], payload?: unknown) {
    if (args[1] !== "archive" && args[1] !== "ls") stop.signal.throwIfAborted();
    const output: string[] = [],
      errors: string[] = [];
    const io: Io = { out: (s) => output.push(s), err: (s) => errors.push(s) };
    const auth = productionAuthIo(io, { ARMADA_URL: origin, ARMADA_TOKEN: token });
    const code = await run([...args, "--org", org, "--json"], io, {
      auth: { ...auth, fetch: request },
      readStdin: async () => JSON.stringify(payload),
    });
    if (code && JSON.parse(errors.join("")).error.code === "conflict") throw new Conflict();
    check(code === 0, `Source CLI ${args[0]} ${args[1]} exited ${code}`);
    return JSON.parse(output.join("")) as T;
  }

  async function post(path: string, body: object, expected = 200) {
    stop.signal.throwIfAborted();
    const response = await request(endpoint(path), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    check(response.status === expected, `REST expected HTTP ${expected}, received HTTP ${response.status}`);
    const result = await response.json();
    if (expected !== 200) {
      const { error } = result as { error?: { code: unknown } };
      check(error?.code === (expected === 409 ? "conflict" : "invalid"));
    }
    return result;
  }

  async function placement(n: number) {
    const { item, revision } = await cli<{
      item: LaunchTemplate;
      revision: { revision: number; definition: TemplateDefinition };
    }>(["template", "get", templateId, "--revision", String(n)]);
    check(item.id === templateId && item.orgId === org && item.status === "active" && revision.revision === n);
    check("hostId" in revision.definition);
    const { hostId, snapshotId, ...settings } = revision.definition;
    check(!settings.secrets?.length && snapshotId && uuid.safeParse(snapshotId).success);
    const snapshot = await cli<DockerSnapshotRecord>(["snapshot", "show", snapshotId, "--provider=docker"]);
    const { id, orgId, hostAvailable, status, installationId } = snapshot;
    check(id === snapshotId.toLowerCase() && orgId === org && snapshot.hostId === hostId.toLowerCase());
    check(hostAvailable && status === "ready");
    return { id, hostId: snapshot.hostId, installationId, settings };
  }

  const first = await placement(1);
  const second = await placement(2);
  check(first.hostId === second.hostId && first.installationId === second.installationId && first.id !== second.id);
  check(isDeepStrictEqual(first.settings, second.settings));
  console.log("PASS Pinned snapshot placements");

  const freshRef = () => `durable-smoke-${crypto.randomUUID()}`;
  async function create() {
    const agent = await cli([
      "durable",
      "create",
      `--external-ref=${freshRef()}`,
      "--provider=docker",
      `--template-id=${templateId}`,
      "--template-revision=1",
      "--entrypoint=node",
      "--entrypoint-arg=/app/actor.mjs",
      "--idle-timeout-seconds=15",
    ]);
    check(ids.has(agent.id) && agent.goldenId === null);
    return { id: agent.id, nonce: crypto.randomUUID(), generation: 0 };
  }

  type Probe = Awaited<ReturnType<typeof create>>;
  async function get({ id }: Probe) {
    const agent = await cli(["durable", "get", id]);
    check(agent.id === id && agent.orgId === org && agent.templateId === templateId && agent.goldenId === null);
    return agent;
  }
  const eventIds = new Set<string>();
  type Proof = { duplicate: string; foreign: string };
  async function step(agent: Probe, counter: number, expectedImage: string, proof?: Proof | "failed") {
    const expected = proof === "failed" ? "failed" : "acked";
    const type = typeof proof === "object" ? "confirm" : "step";
    const idempotencyKey = crypto.randomUUID();
    const keys = proof === "failed" ? undefined : proof;
    const payload = { actorId: agent.id, nonce: agent.nonce, counter, expectedImage, ...keys };
    const args = ["durable", "send", agent.id, "--type", type, "--idempotency-key", idempotencyKey, "--payload", "-"];
    const initial = await cli<Receipt>(args, payload);
    check(initial.status === "queued" && !eventIds.has(initial.id));
    eventIds.add(initial.id);
    await until(async () => {
      const body = await post(`/${agent.id}/events`, { idempotencyKey, type, payload });
      const receipt = ops.enqueueEvent.output.parse(body);
      check(receipt.id === initial.id, "REST replay changed the event ID");
      if (receipt.status === "queued" || receipt.status === "dispatched") return false;
      check(receipt.status === expected, `Step ${counter} expected ${expected}, received ${receipt.status}`);
      return true;
    });
    const replay = async () => {
      const receipt = await cli<Receipt>(args, payload);
      check(receipt.id === initial.id && receipt.status === expected, "CLI replay changed the terminal receipt");
    };
    await replay();
    return { replay, key: idempotencyKey };
  }

  async function waitForSleep(agent: Probe, revision: number) {
    await until(async () => {
      const current = await get(agent);
      check(current.templateRevision === revision);
      check(current.status !== "error" && current.status !== "archived");
      if (current.status !== "sleeping") return false;
      check(current.activeSandboxId === null && current.generation > agent.generation);
      agent.generation = current.generation;
      return true;
    });
  }

  const source = (templateRevision: number) => ({ templateId, templateRevision });
  async function changeImage(agent: Probe) {
    for (const delay of [0, 2000, 5000, 10000, 30000, 60000]) {
      if (delay) await sleep(delay, undefined, { signal: stop.signal });
      const current = await get(agent);
      check(current.generation === agent.generation && current.status === "sleeping" && !current.activeSandboxId);
      check(current.templateRevision === 1);
      try {
        const updated = await cli([
          "durable",
          "image",
          agent.id,
          `--expected-generation=${agent.generation}`,
          "--template-revision=2",
          "--allow-definition-change",
        ]);
        check(updated.id === agent.id && updated.generation === agent.generation && updated.templateRevision === 2);
        check(updated.status === "sleeping" && !updated.activeSandboxId && updated.templateId === templateId);
        return;
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
      }
    }
    throw new Conflict();
  }

  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const a = await create();
    const b = await create();
    check(a.id !== b.id);
    console.log("PASS Two sleeping agents created");

    const wrongSource = { externalRef: freshRef(), provider: "docker", goldenId: first.id };
    await post("", { ...wrongSource, entrypoint: ["node", "/app/actor.mjs"] }, 400);
    const imagePath = `/${a.id}/image`;
    await post(`/${a.id}/events`, { type: "step", idempotencyKey: "short", payload: null }, 400);
    await post(imagePath, { expectedGeneration: 0, expected: source(2), target: source(2) }, 409);
    await post(imagePath, { expectedGeneration: 0, expected: source(1), target: { goldenId: second.id } }, 400);
    console.log("PASS Invalid input, wrong source and stale expected revision rejected");

    const [eventA, eventB] = await both(step(a, 1, "image-A"), step(b, 1, "image-A"));
    const [left, right] = await both(get(a), get(b));
    check(left.status === "running" && right.status === "running");
    check(left.activeSandboxId && right.activeSandboxId && left.activeSandboxId !== right.activeSandboxId);
    const duplicate = await step(a, 1, "image-A", "failed");
    const foreign = await step({ ...a, nonce: b.nonce }, 2, "image-A", "failed");
    console.log("PASS Concurrent actors and stable ACK replay");
    await both(waitForSleep(a, 1), waitForSleep(b, 1));
    console.log("PASS First sleep and detachment");
    if (pause) await checkpoint(stop.signal);

    await both(eventA.replay(), eventB.replay());
    for (const agent of [a, b]) {
      const current = await get(agent);
      check(current.status === "sleeping" && current.generation === agent.generation && !current.activeSandboxId);
    }
    console.log("PASS Duplicate sends after sleep preserved both ACKs without a new wake");
    const proof = { duplicate: duplicate.key, foreign: foreign.key };
    await both(step(a, 2, "image-A", proof), step(b, 2, "image-A"));
    await both(waitForSleep(a, 1), waitForSleep(b, 1));
    console.log("PASS Actor confirmed both rejections and both counters advanced across sleep");

    await changeImage(a);
    console.log("PASS Same-host revision change preserved identity and generation");
    if (cross) {
      const other = await placement(3);
      check(other.hostId !== first.hostId && other.installationId !== first.installationId);
      check(other.id !== first.id && other.id !== second.id);
      check(isDeepStrictEqual(other.settings, first.settings));
      await post(
        imagePath,
        { expectedGeneration: a.generation, expected: source(2), target: source(3), allowDefinitionChange: true },
        400,
      );
      const current = await get(a);
      check(current.templateRevision === 2 && current.generation === a.generation && current.status === "sleeping");
      console.log("PASS Cross-host revision refused with definition changes allowed");
    } else console.log("SKIP Cross-host refusal requires revision 3");

    await both(step(a, 3, "image-B"), step(b, 3, "image-A"));
    await both(waitForSleep(a, 2), waitForSleep(b, 1));
    console.log("PASS Independent image markers and persisted counters on third wake");
  } finally {
    let clean = !unresolved;
    for (const id of ids) {
      try {
        const receipt = await cli<ArchiveDurableAgentResponse>(["durable", "archive", id, "--yes"]);
        check(receipt.id === id && receipt.status === "archived");
      } catch {
        clean = false;
      }
    }
    if (unresolved) {
      console.error("FAIL Unresolved creation. Isolated lab cleanup required.");
      for (const delay of [0, 1000, 2000]) {
        try {
          if (delay) await sleep(delay, undefined, { signal: stop.signal });
          const { agents } = await cli<{ agents: DurableAgent[] }>(["durable", "ls"]);
          if (agents.some((agent) => agent.orgId === org && agent.externalRef === unresolved)) {
            console.error("Unverified matching reference left untouched.");
            break;
          }
        } catch {
          if (stop.signal.aborted) break;
        }
      }
    }
    if (ids.size) console.log(clean ? `PASS Received ${ids.size} archive receipts` : "FAIL Archive incomplete");
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    stop.signal.throwIfAborted();
    check(clean);
  }
}

if (import.meta.main) {
  try {
    await smoke(process.env);
  } catch {
    console.error("FAIL Durable Docker smoke. Check configuration, capability and the last completed step.");
    process.exitCode = 1;
  }
}
