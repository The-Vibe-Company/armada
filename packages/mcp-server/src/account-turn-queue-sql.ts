export const OWNER_STOP_MESSAGE = "Dispatch refused by owner stop.";
export const REFUSE_STOPPED_SANDBOX_TURNS = `refused as (update public.account_turn_queue q set state='failed',failure_reason='${OWNER_STOP_MESSAGE}' from updated u where q.sandbox_id=u.id and q.state in ('queued','dispatching'))`;
