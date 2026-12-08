-- Optional per-endpoint event type filter so durable-agent endpoints do not receive
-- unrelated sandbox lifecycle webhooks and clog the outbound webhook queue.
-- NULL means all events (preserves existing endpoints unchanged).
begin;

alter table public.outbound_webhook_endpoints
  add column if not exists event_types text[];

alter table public.outbound_webhook_endpoints
  drop constraint if exists outbound_webhook_endpoints_event_types_nonempty;
alter table public.outbound_webhook_endpoints
  add constraint outbound_webhook_endpoints_event_types_nonempty
  check (event_types is null or cardinality(event_types) > 0);

create or replace function public.filter_outbound_webhook_delivery() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  allowed text[];
  ev_type text;
begin
  select e.event_types into allowed
  from public.outbound_webhook_endpoints e
  where e.id = new.endpoint_id;
  if allowed is not null then
    ev_type := new.payload ->> 'type';
    if ev_type is null or not (ev_type = any(allowed)) then
      return null;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.filter_outbound_webhook_delivery() from public, anon, authenticated;

drop trigger if exists outbound_webhook_delivery_event_filter on public.outbound_webhook_deliveries;
create trigger outbound_webhook_delivery_event_filter
  before insert on public.outbound_webhook_deliveries
  for each row execute function public.filter_outbound_webhook_delivery();

commit;
