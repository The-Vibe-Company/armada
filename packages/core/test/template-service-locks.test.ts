import { expect, spyOn, test } from "bun:test";
import type { Sql } from "../src/golden-store.ts";
import * as core from "../src/index.ts";
import { createTemplateService, TemplateLaunchRefusal } from "../src/server.ts";

const orgId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const templateId = "33333333-3333-4333-8333-333333333333";
const revisionId = "44444444-4444-4444-8444-444444444444";
const goldenId = "55555555-5555-4555-8555-555555555555";
const credentialId = "66666666-6666-4666-8666-666666666666";
const sandboxId = "77777777-7777-4777-8777-777777777777";
const receiptId = "88888888-8888-4888-8888-888888888888";

const actor = { userId, orgs: [{ orgId }] };

const definition = {
  goldenId,
  provider: "modal" as const,
  goldenBinding: { workspace: "ws", environment: "main", appId: "ap-1" },
  harness: "opencode" as const,
  model: "gpt-5.4",
  reasoningEffort: "medium",
  connections: [],
  variables: [],
  skills: [],
  modelAccount: { id: credentialId, version: 1 },
};

const headerRow = {
  id: templateId,
  org_id: orgId,
  owner_id: userId,
  scope: "org" as const,
  name: "tvc-ao",
  status: "active" as const,
  current_revision: 1,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const goldenRow = {
  id: goldenId,
  org_id: orgId,
  owner_id: userId,
  name: "tvc-ao-dev",
  provider: "modal" as const,
  visibility: "org" as const,
  provider_sandbox_id: null,
  provider_snapshot_id: "im-1",
  modal_workspace: "ws",
  modal_environment: "main",
  modal_app_id: "ap-1",
  config: { repos: [{ url: "https://github.com/org/app", dir: "app" }], init: [] },
  created_at: "2026-01-01T00:00:00Z",
};

function createRecordingSql() {
  const templateLockStatements: string[] = [];
  let savedRequest: Record<string, unknown> | undefined;
  const sql: Sql = {
    async query<T>(statement: string, params?: unknown[]) {
      if (statement.includes("from public.launch_templates where id=$1")) {
        templateLockStatements.push(statement);
        return { rows: [headerRow] as T[] };
      }
      if (statement.includes("from public.members")) {
        return { rows: [{ role: "admin" }] as T[] };
      }
      if (statement.includes("from public.launch_template_revisions")) {
        return { rows: [{ id: revisionId, revision: 1, definition, digest: "a".repeat(64) }] as T[] };
      }
      if (statement.includes("from public.goldens")) {
        return { rows: [goldenRow] as T[] };
      }
      if (statement.includes("from public.golden_snapshot_retirements")) {
        return { rows: [] as T[] };
      }
      if (statement.includes("from public.credentials")) {
        return { rows: [{ version: 1, scope: "org", kind: "morph", status: "active" }] as T[] };
      }
      if (statement.includes("from public.mcp_actor_epochs")) {
        return { rows: [{ epoch: "1" }] as T[] };
      }
      if (statement.includes("insert into public.template_launch_requests")) {
        savedRequest = {
          id: receiptId,
          org_id: orgId,
          actor_id: userId,
          client_key: params?.[2],
          digest: params?.[3],
          template_id: templateId,
          revision_id: revisionId,
          manifest: JSON.parse(String(params?.[6])),
          sandbox_id: sandboxId,
          state: "claimed",
          reason: null,
          result: null,
        };
        return { rows: [savedRequest] as T[] };
      }
      if (statement.includes("update public.template_launch_requests set state='failed'")) {
        savedRequest = {
          ...savedRequest,
          state: "failed",
          reason: params?.[1],
          result: JSON.parse(String(params?.[2])),
        };
        return { rows: [{ id: receiptId }] as T[] };
      }
      if (statement.includes("from public.template_launch_requests")) {
        if (statement.includes("state='succeeded'")) {
          return {
            rows: [
              {
                id: receiptId,
                org_id: orgId,
                actor_id: userId,
                client_key: "launch-1",
                digest: "d".repeat(64),
                template_id: templateId,
                revision_id: revisionId,
                manifest: {
                  version: 1,
                  templateId,
                  revisionId,
                  revision: 1,
                  revisionHash: "a".repeat(64),
                  golden: {
                    id: goldenId,
                    orgId,
                    ownerId: userId,
                    name: "tvc-ao-dev",
                    provider: "modal",
                    visibility: "org",
                    providerSnapshotId: "im-1",
                    modal: { workspace: "ws", environment: "main", appId: "ap-1" },
                    config: {},
                    status: "ready",
                    lastError: null,
                    createdAt: "2026-01-01T00:00:00Z",
                    updatedAt: "2026-01-01T00:00:00Z",
                  },
                  definition,
                  connections: [],
                  variables: {},
                  variableProvenance: [],
                  account: { id: credentialId, version: 1 },
                  actorEpoch: 1,
                  actorId: userId,
                  requestKey: "launch-1",
                },
                sandbox_id: sandboxId,
                state: "succeeded",
                reason: null,
                result: null,
              },
            ] as T[],
          };
        }
        return { rows: (savedRequest ? [savedRequest] : []) as T[] };
      }
      if (statement.includes("update public.launch_templates set status='deleted'")) {
        return { rows: [{ ...headerRow, status: "deleted" }] as T[] };
      }
      if (statement.includes("update public.launch_templates set current_revision=current_revision+1")) {
        return { rows: [{ ...headerRow, current_revision: 2 }] as T[] };
      }
      if (statement.includes("insert into public.launch_template_revisions")) {
        return { rows: [{ id: revisionId, revision: 2, definition, digest: "b".repeat(64) }] as T[] };
      }
      return { rows: [] as T[] };
    },
    transaction: (work) => work(sql),
  };
  return {
    sql,
    stores: {
      goldens: core.createSqlGoldenStore(sql),
      sandboxes: core.createSqlSandboxStore(sql),
      credentials: {
        resolve: async () => ({
          binding: { credentialId, credentialVersion: 1 },
          env: {},
          secrets: [],
          codexAuthJson: false,
        }),
      },
    },
    templateLockStatements,
    get request() {
      return savedRequest;
    },
    markSucceeded() {
      if (savedRequest) {
        savedRequest = { ...savedRequest, state: "succeeded", result: { requestId: receiptId, state: "succeeded" } };
      }
    },
  };
}

test("template refusal errors stay off the browser entry point", () => {
  expect(core).not.toHaveProperty("TemplateLaunchRefusal");
  expect(new TemplateLaunchRefusal("reference_unavailable")).toBeInstanceOf(core.VaultError);
});

test.each(["secret_version_changed", "variable_unavailable"] as const)(
  "template admission records and replays %s independently of wording",
  async (reason) => {
    const db = createRecordingSql();
    const service = createTemplateService(db.sql);
    const message = "The binding needs attention.";
    const input = { org: orgId, id: templateId, requestKey: "launch-1", skipSkillDefaults: true };
    const launch = () =>
      service.command(actor, "launch", input, {
        stores: db.stores,
        admitModal: async () => {
          throw new TemplateLaunchRefusal(reason, message);
        },
      });
    const warning = spyOn(console, "warn");
    try {
      await expect(launch()).rejects.toMatchObject({ code: "conflict", reason, message });
      expect(db.request).toMatchObject({
        state: "failed",
        reason,
        result: { state: "failed", reason, failureCode: "conflict", vaultCode: "conflict", message },
      });
      await expect(launch()).rejects.toBeInstanceOf(TemplateLaunchRefusal);
      const diagnostic = ["armada: template launch refused", { reason, templateId, orgId }];
      expect(warning.mock.calls).toEqual([diagnostic, diagnostic]);
    } finally {
      warning.mockRestore();
    }
  },
);

const installMessage = "Skillpack installation failed: skillpack_install_nonzero.";
const skillFailure = { reason: "skillpack_credential_missing", stage: "credential" } as const;
const typedInstall = new core.LaunchError("start_failed", "Launch failed.", { skillFailure });
const twiceWrappedInstall = new Error("wrapper", { cause: new Error("wrapper", { cause: typedInstall }) });

test.each([
  ["conflict", new core.VaultError("conflict", "Template launch refused: secret_unavailable.")],
  [
    "variable_version_changed",
    new core.LaunchError("start_failed", "Launch failed.", {
      cause: new TemplateLaunchRefusal("variable_version_changed", "Check this variable."),
    }),
  ],
  ["skillpack_credential_missing", typedInstall],
  [
    "skillpack_credential_missing",
    new core.LaunchError("start_failed", installMessage, { cause: twiceWrappedInstall }),
  ],
  [
    "skillpack_install_nonzero",
    new core.LaunchError("start_failed", installMessage, {
      cause: new Error("wrapper", { cause: twiceWrappedInstall }),
    }),
  ],
  [
    "skillpack_credential_missing",
    new core.LaunchError("start_failed", installMessage, {
      skillFailure,
      cause: new TemplateLaunchRefusal("variable_unavailable"),
    }),
  ],
  ["skillpack_install_nonzero", new core.LaunchError("start_failed", installMessage)],
  [
    "skillpack_skill_unavailable",
    new core.LaunchError("start_failed", "Skillpack installation failed: skillpack_skill_unavailable.", {
      cause: new Error(installMessage),
    }),
  ],
  ["start_failed", new core.LaunchError("start_failed", "Launch failed.", { cause: new Error("unclassified") })],
  ["start_failed", new core.LaunchError("start_failed", "Skillpack installation failed: skillpack_unknown.")],
] as const)("scheduled template admission records the reason %s", async (reason, error) => {
  const db = createRecordingSql();
  const result = await createTemplateService(db.sql).command(
    actor,
    "launch",
    { org: orgId, id: templateId, requestKey: "routine:launch-1", skipSkillDefaults: true },
    {
      stores: db.stores,
      scheduled: true,
      fenceAdmission: async () => {},
      admitModal: async () => {
        throw error;
      },
    },
  );
  expect(db.request).toMatchObject({ state: "failed", reason });
  expect(result).toMatchObject({ state: "failed", reason, failureCode: error.code });
});

test("template read and launch paths lock launch_templates FOR SHARE while mutations lock FOR UPDATE", async () => {
  const { sql, stores, templateLockStatements, markSucceeded } = createRecordingSql();
  const service = createTemplateService(sql);

  await service.command(actor, "get", { org: orgId, id: templateId });
  expect(templateLockStatements).toHaveLength(1);
  expect(templateLockStatements[0]).toEndWith("for share");

  templateLockStatements.length = 0;
  const launchResult = await service.command(
    actor,
    "launch",
    { org: orgId, id: templateId, requestKey: "launch-1", skipSkillDefaults: true },
    {
      stores,
      admitModal: async (_actor, _golden, _request, pin) => {
        await pin.revalidate(sql);
        markSucceeded();
        return {} as never;
      },
    },
  );
  expect(launchResult).toMatchObject({ state: "succeeded" });
  expect(templateLockStatements).toHaveLength(3);
  for (const statement of templateLockStatements) {
    expect(statement).toEndWith("for share");
  }

  templateLockStatements.length = 0;
  await service.validateBindingInTransaction(sql, actor, orgId, templateId);
  expect(templateLockStatements).toHaveLength(1);
  expect(templateLockStatements[0]).toEndWith("for share");

  templateLockStatements.length = 0;
  await service.revalidateGoldenJob(sql, sandboxId, receiptId);
  expect(templateLockStatements).toHaveLength(1);
  expect(templateLockStatements[0]).toEndWith("for share nowait");

  templateLockStatements.length = 0;
  await service.command(actor, "publish", {
    org: orgId,
    id: templateId,
    expectedRevision: 1,
    definition: {
      goldenId,
      provider: "modal",
      harness: "opencode",
      connections: [],
      variables: [],
      skills: [],
      modelAccount: { id: credentialId, version: 1 },
    },
  });
  expect(templateLockStatements).toHaveLength(1);
  expect(templateLockStatements[0]).toEndWith("for update");

  templateLockStatements.length = 0;
  await service.command(actor, "delete", { org: orgId, id: templateId, expectedRevision: 1 });
  expect(templateLockStatements).toHaveLength(1);
  expect(templateLockStatements[0]).toEndWith("for update");
});
