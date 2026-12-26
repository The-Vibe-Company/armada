# Run a durable counter on a fresh Docker host

Send two events with an idle stop between them. The second event can only succeed
if the counter survived on the same host installation.

Use a CLI, server and host daemon that support Docker durable agents. Your
[registered host](own-machine-quickstart.md#2-register-the-docker-machine) needs
free capacity. The daemon and sandbox must reach the server over trusted HTTPS.
The host's Docker engine must support the [official image](official-sandbox-image.md)
for `linux/amd64` and allow anonymous pulls from GitHub Container Registry (GHCR).

**Optional prefetch for slow links.** On first wake, the daemon automatically
pulls a missing image with a five-minute deadline. If the download might take
longer, the host owner can prefetch it on the same Docker engine before step 1.
Use the [image lookup](releasing.md#production-approval) for the deployed server's
release run. For a source build without a release pin, use that build's
[`SOURCE_SANDBOX_IMAGE`](../packages/core/src/official-sandbox-image.ts).
Replace `DIGEST` with the 64 hex digits after `sha256:` and run
`docker image pull --platform linux/amd64 ghcr.io/the-vibe-company/armada-sandbox@sha256:DIGEST`.

Select an authenticated Armada CLI session for that server. Run the blocks in
one shell with Node 18.20.4 or newer. Stop if a command fails.

## Pin a personal template to the host

Find your organization UUID with `armada org list`, then choose an `online` host
from the list below. Check that `placement` is true.

```sh
ORG=ORG_UUID
armada host ls --org "$ORG" --json
```

Refresh the list until the selected host reports `resources.capacity` greater
than `running` before creating the first agent. The first automatic resource
sample can show zero slots on a newly registered host.

Omitting `snapshotId` selects the official image. The template requires a harness
name, but this actor needs no model account, GitHub account or extra packages.

```sh
HOST_ID=HOST_UUID
COUNTER_NAME="docker-counter-$(date +%s)"
TEMPLATE=$(
  receipt=$(armada api templates/create - <<JSON
{"org":"$ORG","name":"$COUNTER_NAME","scope":"personal",
 "definition":{"provider":"docker","hostId":"$HOST_ID","harness":"codex"}}
JSON
  ) || exit 1
  printf '%s\n' "$receipt" | node -e '
    try {
      const { id, currentRevision } = JSON.parse(require("node:fs").readFileSync(0, "utf8")).item;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (currentRevision !== 1 || typeof id !== "string" || !uuid.test(id)) throw Error();
      console.log(id);
    } catch { process.exitCode = 1; }
  '
)
printf '%s\n' "${TEMPLATE:?Could not confirm template creation}"
```

## Create the sleeping agent

Continue only if the previous block printed a template UUID. Each wake runs
this program using only Node 18.20.4 built-ins. Entrypoint arguments are
visible in agent metadata. Keep them free of credentials and private data.

```sh
ACTOR=$(cat <<'ACTOR_JS'
const fs = require("node:fs");
const file = process.env.ARMADA_STATE_DIR + "/counter.json";
const valid = (n, key) => (n === 1 || n === 2) && key === "docker-counter-step-" + n;

require("node:http").createServer(async (req, res) => {
  const reply = code => res.writeHead(code).end();
  const route = req.method + " " + req.url;
  if (route === "GET /health" || route === "POST /drain") return reply(204);
  if (route !== "POST /events") return reply(404);
  try {
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    const { type, payload: step, idempotencyKey: key } = JSON.parse(body);
    if (type !== "increment" || !valid(step, key)) return reply(409);
    let count = 0;
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!valid(saved.count, saved.key)) return reply(409);
      count = saved.count;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (step > count + 1) return reply(409);
    if (step > count) {
      fs.writeFileSync(file + ".tmp", JSON.stringify({ count: step, key }));
      fs.renameSync(file + ".tmp", file);
    }
    reply(204);
  } catch { reply(500); }
}).listen(Number(process.env.ARMADA_ACTOR_PORT), "127.0.0.1");
ACTOR_JS
)
armada durable create --org "$ORG" --external-ref "$COUNTER_NAME" --provider docker \
  --template-id "${TEMPLATE:?Missing template ID}" --template-revision 1 --idle-timeout-seconds 15 \
  --entrypoint node --entrypoint-arg=-e --entrypoint-arg "$ACTOR"
```

## Wake, wait for sleep, then wake again

Use the **agent ID** from `durable create`. Each step has one fixed key and
sends its number as JSON on stdin.

```sh
AGENT=AGENT_UUID
send_step() {
  printf '%s\n' "$1" | armada durable send "$AGENT" --org "$ORG" --type increment \
    --payload - --idempotency-key "docker-counter-step-$1" --json
}
send_step 1
```

Check the JSON `status` after every send. `armada durable send` can exit with
code 0 for a `failed` event. If either step returns `failed`, go directly to
[Archive the test agent](#archive-the-test-agent).

Repeat `send_step 1` while the receipt says `queued` or `dispatched`. Reusing the
same key and body returns the same event ID and its current status. Once it
says `acked`, repeat this lookup until `status` is `sleeping` and
`activeSandboxId` is `null`. Record `generation`. Draining and removal can take
longer than the 15-second idle timeout.

```sh
armada durable get "$AGENT" --org "$ORG" --json
```

Only after the first sleep, send the second step.

```sh
send_step 2
```

Repeat `send_step 2` while the new event is `queued` or `dispatched`. Step 2
succeeds only when its receipt says `acked` **and** `durable get` shows a
`generation` higher than the one recorded after step 1. The actor requires
the saved first step and atomically records the second before replying.
Redelivery of either step leaves the count unchanged.

## Archive the test agent

```sh
armada durable archive "$AGENT" --org "$ORG" --yes --json
```

`archived` confirms the request. Cleanup runs asynchronously. Keep the original
host online so Armada can stop any remaining sandbox and permanently delete
the state volume. The template remains.

## Snapshot paths

For a separate snapshot test, a repository checkout lives at `/home/user/<dir>`.
Use `/home/user/<dir>/actor.mjs` for a file at its root. The
[image test](api/README.md#manual-verification-recipe-disposable-synthetic-actor-only)
uses `/app/actor.mjs` because that test image already has the actor installed there.
