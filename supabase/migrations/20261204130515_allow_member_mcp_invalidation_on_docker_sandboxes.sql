begin;

-- Updating or removing a member from the dashboard (role = 'authenticated') fires the
-- SECURITY DEFINER trigger emit_mcp_invalidation(), which increments sandboxes.mcp_generation
-- for that member's sandboxes. Allow that exact trigger-driven mcp_generation-only bump on
-- Docker sandboxes while keeping direct JWT writes and top-level SECURITY DEFINER RPCs blocked.
do $migration$
declare
  original text := pg_get_functiondef('public.sandboxes_provider_guard()'::regprocedure);
  target text := E'    if current_setting(''role'', true) in (''authenticated'', ''anon'') then\n      raise exception ''Docker sandboxes are written by the Armada server only'' using errcode = ''42501'';\n    end if;';
  replacement text := E'    if current_setting(''role'', true) in (''authenticated'', ''anon'')\n      and not (\n        tg_op = ''UPDATE''\n        and old.provider = ''docker''\n        and new.provider = ''docker''\n        and pg_trigger_depth() > 1\n        and new.mcp_generation = old.mcp_generation + 1\n        and (to_jsonb(new) - ''mcp_generation'') = (to_jsonb(old) - ''mcp_generation'')\n      ) then\n      raise exception ''Docker sandboxes are written by the Armada server only'' using errcode = ''42501'';\n    end if;';
  revised text;
begin
  if position(target in original) = 0 then
    raise exception 'sandboxes_provider_guard Docker role guard did not match expected text';
  end if;
  revised := replace(original, target, replacement);
  if revised = original or position('pg_trigger_depth() > 1' in revised) = 0 then
    raise exception 'sandboxes_provider_guard patch failed';
  end if;
  execute revised;
end
$migration$;

commit;
