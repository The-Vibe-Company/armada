import { normalizeGitHubGoldenConfig, parseGoldenConfig, redactKnownTokens } from "@armada/core";
import { dockerLaunchRepositories, dockerStartupDiagnostic, type sandboxCheckOperations } from "@armada/core/contract";
import { decryptSecret, type Sql } from "@armada/core/server";
import type { z } from "zod";
import type { Caller } from "./caller.ts";
import { SANDBOX_VISIBLE } from "./sandbox-visibility.ts";

type Detail = z.infer<typeof sandboxCheckOperations.sandboxDockerDetail.output>;

export function projectDockerLaunchRepositories(repos: unknown) {
  if (!Array.isArray(repos) || !repos.length) return [];
  return normalizeGitHubGoldenConfig(parseGoldenConfig({ repos, init: [] }))
    .repos.map(({ owner, repo, branch }) => ({ owner, repo, branch }))
    .filter(({ owner, repo, branch }) => [owner, repo, branch].every((value) => redactKnownTokens(value) === value));
}

async function directRepositories(request: Uint8Array<ArrayBuffer>, key: string) {
  try {
    const manifest = JSON.parse(await decryptSecret(request, key));
    if (manifest.request.snapshotId || manifest.snapshotConfig) return [];
    return projectDockerLaunchRepositories(manifest.request.repos);
  } catch {
    return [];
  }
}

export function createSandboxDockerDetail(sql: Sql, key: string) {
  return async (caller: Caller, { id, org }: z.infer<typeof sandboxCheckOperations.sandboxDockerDetail.input.body>) => {
    if (caller.via !== "supabase") return null;
    const {
      rows: [row],
    } = await sql.query<{
      diagnostic: unknown;
      repositories: unknown;
      request_enc: Uint8Array<ArrayBuffer> | null;
    }>(
      `select failure.docker_startup_diagnostic as diagnostic,
         launch.outcome->'docker_launch_repositories' as repositories,
         case when not (launch.outcome ? 'docker_launch_repositories') then launch.payload_enc end as request_enc
       from public.sandboxes s
       left join public.jobs launch on s.docker_snapshot_id is null and launch.sandbox_id=s.id
         and launch.kind='launch' and launch.outcome ? 'docker_actor_epoch'
         and launch.idem_key=format('["request","%s","launch","%s",%s]',
           s.org_id,s.owner_id,to_json(format('["docker","%s"]',s.id)))
       left join lateral (
         select t.docker_startup_diagnostic from public.sandbox_transitions t
         where t.sandbox_id=s.id and t.generation=s.lifecycle_generation and t.to_status='failed'
         order by t.id desc limit 1
       ) failure on s.status='failed'
       where s.id=$3 and s.org_id=$4 and s.provider='docker' and ${SANDBOX_VISIBLE}`,
      [caller.orgs.map(({ orgId }) => orgId), caller.userId, id, org],
    );
    if (!row) return null;
    return {
      startupFailure: dockerStartupDiagnostic.safeParse(row.diagnostic).data ?? null,
      repositories: row.request_enc
        ? await directRepositories(row.request_enc, key)
        : (dockerLaunchRepositories.safeParse(row.repositories).data ?? []),
    } satisfies Detail;
  };
}
