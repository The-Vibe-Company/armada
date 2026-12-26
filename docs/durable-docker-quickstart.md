# Run a durable counter on a fresh Docker host

Send two events with an idle stop between them. The second event can only succeed
if the counter survived on the same host installation.

Use a CLI, server and host daemon that support Docker durable agents. Your
[registered host](own-machine-quickstart.md#2-register-the-docker-machine) needs
free capacity. The daemon and sandbox must reach the server over trusted HTTPS.

Run the blocks in one shell with Node 18.20.4 or newer. Use an environment
that already supplies the HTTPS server origin in `ARMADA_URL` and an authorized
user's `ARMADA_TOKEN`. Keep credentials out of commands and logs.

## Pin a personal template to the host

Find your organization UUID with `armada org list`, then choose an `online` host
from the list below. Check that `placement` is true.

```sh
export ORG=ORG_UUID
armada host ls --org "$ORG" --json
```

Omitting `snapshotId` selects the official image. The template requires a harness
name, but this actor runs Node without a model account, GitHub or extra packages.

```sh
export HOST_ID=HOST_UUID
export COUNTER_NAME="docker-counter-$(date +%s)"
TEMPLATE=$(node --input-type=module <<'TEMPLATE_JS'
try {
  const { ARMADA_URL, ARMADA_TOKEN, ORG, HOST_ID, COUNTER_NAME } = process.env;
  const url = new URL("/api/v1/templates/create", ARMADA_URL);
  if (url.protocol !== "https:" || !ARMADA_TOKEN) throw Error();
  const response = await fetch(url, {
    method: "POST", redirect: "error",
    headers: { authorization: "Bearer " + ARMADA_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ org: ORG, name: COUNTER_NAME, scope: "personal",
      definition: { provider: "docker", hostId: HOST_ID, harness: "codex" } })
  });
  const { item } = response.ok ? await response.json() : {};
  if (!item?.id || item.currentRevision !== 1) throw Error();
  console.log(item.id);
} catch {
  console.error("Could not confirm template creation.");
  process.exitCode = 1;
}
TEMPLATE_JS
) && echo "$TEMPLATE"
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

Repeat `send_step 1` while the receipt says `queued` or `dispatched`. Reusing the
same key and body returns the same event ID and its current status. Stop on
`failed`. Once it says `acked`, repeat this lookup until `status` is `sleeping`
and `activeSandboxId` is `null`. Record `generation`. Draining and removal can
take longer than the 15-second idle timeout.

```sh
armada durable get "$AGENT" --org "$ORG" --json
```

Only after the first sleep, send the second step.

```sh
send_step 2
```

Repeat `send_step 2` until the new event ID shows `acked` or `failed`. Check
`durable get` again for a higher generation. An ACK confirms the actor read
step 1 and atomically saved step 2 before replying. Redelivery of either step
leaves the count unchanged. Missing state on step 2 fails the event.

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
