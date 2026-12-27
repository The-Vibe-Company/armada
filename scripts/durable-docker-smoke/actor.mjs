import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const present = (value) => typeof value === "string" && value.length > 0;

export function deliver({ actorId, dir, image }, { type, idempotencyKey, payload }) {
  const { nonce, counter, expectedImage } = payload ?? {};
  if (!["step", "confirm"].includes(type) || !present(idempotencyKey) || !present(nonce)) return 400;
  if (!Number.isSafeInteger(counter) || counter < 1) return 400;
  if (payload.actorId !== actorId || expectedImage !== image) return 409;

  const file = join(dir, "counter.json");
  const actor = digest(actorId),
    owner = digest(nonce);
  const key = digest(idempotencyKey);
  const options = { mode: 0o600, flush: true };
  if (counter === 1 && type === "step") {
    try {
      writeFileSync(file, JSON.stringify({ actor, owner, keys: [key] }), { ...options, flag: "wx" });
      return 204;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const state = JSON.parse(readFileSync(file, "utf8"));
  if (state.actor !== actor || !Array.isArray(state.keys) || !state.keys.length) return 409;
  function commit(change, status) {
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...state, ...change }), options);
    renameSync(`${file}.tmp`, file);
    return status;
  }
  if (state.owner !== owner) return commit({ foreign: key }, 409);
  if (type === "confirm") {
    for (const name of ["duplicate", "foreign"]) {
      if (!present(payload[name]) || state[name] !== digest(payload[name])) return 409;
    }
  }
  if (state.keys[counter - 1] === key) return 204;
  if (counter === 1) return commit({ duplicate: key }, 409);
  if (counter !== state.keys.length + 1 || state.keys.includes(key)) return 409;
  return commit({ keys: [...state.keys, key] }, 204);
}

export function actorServer(config) {
  const server = createServer(async (req, res) => {
    const finish = (status) => res.writeHead(status).end();
    if (req.method === "GET" && req.url === "/health") return finish(204);
    if (req.method === "POST" && req.url === "/drain") {
      finish(204);
      return server.close();
    }
    if (req.method !== "POST" || req.url !== "/events") return finish(404);
    try {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) {
        body += chunk;
        if (body.length > 4096) return finish(413);
      }
      finish(deliver(config, JSON.parse(body)));
    } catch {
      finish(500);
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { ARMADA_ACTOR_ID: actorId, ARMADA_STATE_DIR: dir, ARMADA_ACTOR_PORT } = process.env;
    const port = Number(ARMADA_ACTOR_PORT);
    const image = readFileSync("/app/image-id", "utf8").trim();
    if (!actorId || !isAbsolute(dir) || !Number.isInteger(port) || port < 1 || !["image-A", "image-B"].includes(image))
      throw new Error("invalid configuration");
    const server = actorServer({ actorId, dir, image });
    server.on("error", () => {
      process.exitCode = 1;
    });
    server.listen(port, "127.0.0.1");
  } catch {
    process.exitCode = 1;
  }
}
