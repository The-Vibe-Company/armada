export function modalLaunchSetupKeySql(sandbox = "s") {
  return `format('["internal","%s","launch_initial_turn","%s",%s,"%s"]',
    ${sandbox}.org_id,${sandbox}.id,${sandbox}.lifecycle_generation,${sandbox}.id)`;
}

function eligibleSandbox(sandbox: string) {
  return `${sandbox}.deleted_at is null and ${sandbox}.stopped_at is null
    and ${sandbox}.status in ('starting','ready','running','stopping')`;
}

// The runtime records acceptance before either the task or the queue receipt is
// published. Look up only the latest accepted prompt in this incarnation, then
// check settlement so a finished successor cannot uncover an older prompt.
function unpublishedRuntimeWork(sandbox: string) {
  return `exists(
    select 1 from public.runtime_enrolments e
    cross join lateral (
      select c.request_id,c.accepted_prompt_id::text as prompt_id
      from public.runtime_commands c
      where c.sandbox_id=e.sandbox_id and c.epoch=e.epoch
        and c.accepted_prompt_id is not null and c.result_enc is not null
      order by c.sequence desc limit 1
    ) accepted
    join public.account_turn_queue turn on turn.sandbox_id=e.sandbox_id
      and turn.request_id=substring(accepted.request_id from
        '^(?:follow_|docker_prompt_|resume_)([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$')::uuid
    where e.sandbox_id=${sandbox}.id and e.lifecycle_generation=${sandbox}.lifecycle_generation
      and turn.dispatch_generation=e.lifecycle_generation and turn.state in ('dispatching','admitted')
      and turn.account_id=${sandbox}.credential_id and turn.credential_version=${sandbox}.credential_version
      and turn.org_id=${sandbox}.org_id and turn.owner_id=${sandbox}.owner_id
      and turn.native_prompt_id=accepted.prompt_id and ${sandbox}.task_prompt_id is distinct from accepted.prompt_id
      and not exists(select 1 from public.runtime_idle_turns idle
        where idle.sandbox_id=e.sandbox_id and idle.prompt_id=accepted.prompt_id and idle.settled))`;
}

function activeSandboxWork(sandbox: string) {
  return `${sandbox}.status='starting' or ${sandbox}.activity_lease_id is not null
    or (${sandbox}.task_prompt_id is not null and not exists(
      select 1 from public.runtime_idle_turns t
      where t.sandbox_id=${sandbox}.id and t.prompt_id=${sandbox}.task_prompt_id and t.settled))
    or ${unpublishedRuntimeWork(sandbox)}`;
}

/** Pending setup counts toward quota but cannot substitute for a turn's dispatch reservation. */
export const ACCOUNT_ACTIVE_WORK_PREDICATE = `${eligibleSandbox("s")} and (${activeSandboxWork("s")})`;

function accountWorkingPredicate(sandbox: string) {
  return `${eligibleSandbox(sandbox)} and (${activeSandboxWork(sandbox)}
    or exists(select 1 from public.jobs setup
      where setup.idem_key=${modalLaunchSetupKeySql(sandbox)} and setup.state in ('queued','leased')))`;
}

export const ACCOUNT_WORKING_PREDICATE = accountWorkingPredicate("s");

export function accountCapacityModelSql(credential: string, model: string) {
  return `(case when ${credential}.kind in ('morph','zai') and starts_with(${model},'armada/')
    and ${credential}.model_limits ? substr(${model},8) and not (${credential}.model_limits ? ${model})
    then substr(${model},8) else ${model} end)`;
}

/** Expressions are static trusted SQL supplied by server code, never user input. */
export function accountWorkingCountSql(account: string, exclude = "null::uuid", model?: string): string {
  const activeModel = model
    ? `,exists(select 1 from public.account_turn_queue unknown_turn
      where unknown_turn.sandbox_id=s.id and (unknown_turn.state in ('admitted','dispatching')
        or (unknown_turn.state='failed' and unknown_turn.dispatch_generation is not null))
        and unknown_turn.model is null) as all_models,
      coalesce((select active.model from public.account_turn_queue active where active.sandbox_id=s.id
        and (active.state in ('admitted','dispatching') or (active.state='failed' and active.dispatch_generation is not null))
        order by active.sequence desc limit 1),s.model) as model`
    : "";
  const filter = model
    ? `join public.credentials capacity on capacity.id=${account}
    where account_work.all_models or ${accountCapacityModelSql("capacity", "account_work.model")}=${accountCapacityModelSql("capacity", model)}`
    : "";
  return `(select count(distinct account_work.id) from (
    select s.id${activeModel} from public.sandboxes s where s.credential_id=${account}
      and s.id is distinct from ${exclude} and ${ACCOUNT_WORKING_PREDICATE}
    -- A terminal uncertain native receipt still owns capacity, including its requested
    -- model, after ordinary admission cleanup removes the transient reservation.
    -- Admission sets dispatch_generation and only a proven pre-dispatch outcome clears it,
    -- so every terminalization of a claimed receipt keeps its charge however it was reached
    -- (dispatch error, cancellation, owner stop, restart sweep). Confirmed physical
    -- stop/delete releases this charge.
    union all select q.sandbox_id${model ? ",q.model is null,q.model" : ""} from public.account_turn_queue q
      join public.sandboxes uncertain on uncertain.id=q.sandbox_id
      where q.account_id=${account} and uncertain.credential_id=q.account_id
        and q.state='failed' and q.dispatch_generation is not null
        and uncertain.stopped_at is null and uncertain.deleted_at is null
        and q.sandbox_id is distinct from ${exclude}
    union all select r.sandbox_id${model ? ",r.model is null,r.model" : ""} from public.account_agent_reservations r
      where r.account_id=${account} and r.sandbox_id is distinct from ${exclude}
        and not exists(select 1 from public.sandboxes ended where ended.id=r.sandbox_id
          and (ended.deleted_at is not null or ended.stopped_at is not null)
          and not exists(select 1 from public.account_turn_queue q where q.sandbox_id=ended.id
            and q.state='dispatching' and q.dispatch_generation=ended.lifecycle_generation))
  ) account_work ${filter})`;
}

/** A queue receipt is not itself evidence of waiting for account capacity. */
export function accountWaitingCountSql(account: string, limit: string, model?: string): string {
  const queuedModel = accountCapacityModelSql("waiting_account", "q.model");
  return `(select count(*) from public.account_turn_queue q join public.sandboxes waiting on waiting.id=q.sandbox_id
    join public.credentials waiting_account on waiting_account.id=q.account_id
    where q.account_id=${account} and q.state='queued' ${model ? `and ${queuedModel}=${model}` : ""}
    and ((${limit} is not null and ${accountWorkingCountSql(account)}>=${limit})
      or (waiting_account.model_limits->>${queuedModel})::integer<=${accountWorkingCountSql(account, "null::uuid", "q.model")})
    and waiting.credential_id=q.account_id and waiting.credential_version=q.credential_version
    and not exists(select 1 from public.account_agent_reservations own_slot where own_slot.sandbox_id=waiting.id and own_slot.account_id=q.account_id)
    and not (${accountWorkingPredicate("waiting")})
    and not exists(select 1 from public.account_turn_queue active where active.sandbox_id=waiting.id and active.state='dispatching')
    and waiting.deleted_at is null and waiting.expires_at>now() and waiting.stop_requested_at is null
    and waiting.status in ('ready','running','stopped')
    and (waiting.status<>'stopped' or waiting.lifecycle_generation=q.queued_generation))`;
}

/** Model usage includes models with work as well as configured limits. */
export function accountModelCountsSql(account: string, limits: string): string {
  return `(select coalesce(jsonb_object_agg(models.model,jsonb_build_object('runningAgents',${accountWorkingCountSql(account, "null::uuid", "models.model")},'waitingAgents',${accountWaitingCountSql(account, `(select model_count_account.max_agents from public.credentials model_count_account where model_count_account.id=${account})`, "models.model")})),'{}'::jsonb) from (
    select distinct ${accountCapacityModelSql("limit_account", "raw.model")} as model from (
    select jsonb_object_keys(${limits}) as model union select s.model from public.sandboxes s where s.credential_id=${account} and s.model is not null
    union select q.model from public.account_turn_queue q where q.account_id=${account} and q.model is not null
    union select r.model from public.account_agent_reservations r where r.account_id=${account} and r.model is not null
    ) raw join public.credentials limit_account on limit_account.id=${account}
  ) models)`;
}
