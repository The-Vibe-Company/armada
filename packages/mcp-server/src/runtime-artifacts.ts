import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ANTIGRAVITY_ARTIFACT } from "../../agent-runtime/src/antigravity-artifact.ts";
import type { Route } from "./http.ts";

const ARTIFACT_DOWNLOAD_IDLE_SECONDS = 120;
const antigravityByDigest = new Map<string, { url: string; archive: { bytes: number } }>(
  [ANTIGRAVITY_ARTIFACT.x64, ANTIGRAVITY_ARTIFACT.arm64].map((pin) => [pin.archive.sha256, pin]),
);

/** Public executable bytes only, deliberately separate from enrolment/model configuration. */
export function createRuntimeArtifactRoute(
  directory: string | undefined,
  configureRequestTimeout?: (request: Request, seconds: number) => void,
  fetcher: typeof fetch = fetch,
): Route {
  const root = directory ? resolve(directory) : undefined;
  return async (request) => {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/api/runtime/artifacts/")) return null;
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    const digest = path.slice("/api/runtime/artifacts/".length);
    if (!root || !/^[a-f0-9]{64}$/.test(digest)) return new Response(null, { status: 404 });
    const file = join(root, digest);
    const antigravity = antigravityByDigest.get(digest);
    try {
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      const bytes = info?.size ?? antigravity?.archive.bytes;
      if (bytes === undefined || (info && !info.isFile())) return new Response(null, { status: 404 });
      let body: Bun.BunFile | Response["body"] = null;
      if (request.method === "GET") {
        configureRequestTimeout?.(request, ARTIFACT_DOWNLOAD_IDLE_SECONDS);
        if (info) body = Bun.file(file);
        else if (antigravity) {
          // Serve the pinned public archive at the same digest route used by existing daemons.
          const upstream = await fetcher(antigravity.url, {
            redirect: "error",
            credentials: "omit",
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(ARTIFACT_DOWNLOAD_IDLE_SECONDS * 1000)]),
          });
          if (upstream.status !== 200 || !upstream.body || upstream.headers.get("content-length") !== String(bytes)) {
            await upstream.body?.cancel();
            return new Response(null, { status: 502 });
          }
          body = upstream.body;
        }
      }
      return new Response(body, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(bytes),
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
          etag: `"${digest}"`,
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  };
}

export interface RuntimeArtifactSet {
  runtime: { sha256: string; bytes: number };
  artifacts: { sha256: string; bytes: number }[];
}
export function runtimeArtifactPin(value: unknown): { sha256: string; bytes: number } | undefined {
  const v = value as { sha256?: unknown; bytes?: unknown } | null;
  return v &&
    typeof v.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(v.sha256) &&
    Number.isSafeInteger(v.bytes) &&
    (v.bytes as number) > 0 &&
    (v.bytes as number) <= 512 * 1024 * 1024
    ? { sha256: v.sha256, bytes: v.bytes as number }
    : undefined;
}
/** Public digests only (no file inventory, versions or configuration) from one deployed manifest. */
export function runtimeArtifactSet(manifest: unknown): RuntimeArtifactSet | undefined {
  const m = manifest as {
    runtime?: unknown;
    harnesses?: unknown;
    opencode?: unknown;
  } | null;
  const runtime = runtimeArtifactPin(m?.runtime);
  if (!runtime || !m?.harnesses || typeof m.harnesses !== "object") return undefined;
  const artifacts = new Map<string, { sha256: string; bytes: number }>();
  for (const harness of Object.values(m.harnesses as Record<string, { archive?: unknown } | null>)) {
    const archive = runtimeArtifactPin(harness?.archive);
    if (archive) artifacts.set(archive.sha256, archive);
  }
  const opencode = runtimeArtifactPin(m.opencode);
  if (opencode) artifacts.set(opencode.sha256, opencode);
  return { runtime, artifacts: [...artifacts.values()] };
}

/**
 * `GET /api/runtime/artifact-sets/<runtime sha256>` lets a Docker host warm its shared cache with the
 * public artifacts deployed alongside the runtime it was asked to bootstrap (#2562). Unknown digests
 * are 404; the response is a projection of already-public digest-named bytes, never credentials.
 */
export function createRuntimeArtifactSetRoute(manifest: unknown): Route {
  const set = runtimeArtifactSet(manifest);
  const architecture = (manifest as { architecture?: unknown } | null)?.architecture;
  if (set && (architecture === "x64" || architecture === "arm64")) {
    const { archive } = ANTIGRAVITY_ARTIFACT[architecture];
    if (!set.artifacts.some(({ sha256 }) => sha256 === archive.sha256)) set.artifacts.push(archive);
  }
  return async (request) => {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/api/runtime/artifact-sets/")) return null;
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
    if (!set || path.slice("/api/runtime/artifact-sets/".length) !== set.runtime.sha256)
      return new Response(null, { status: 404 });
    return Response.json(set, {
      headers: { "cache-control": "no-cache", "x-content-type-options": "nosniff" },
    });
  };
}
