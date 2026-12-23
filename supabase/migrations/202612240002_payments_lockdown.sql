-- Run LAST, after posting and cancelling work through the new function.
-- After this the app cannot create or cancel jobs directly.
begin;
revoke insert on public.jobs from authenticated;
revoke insert (user_id, category, address, when_text, details, amount, price, service_fee, status)
  on public.jobs from authenticated;

create or replace function public.jobs_guard_client_update()
returns trigger language plpgsql as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if new.status is distinct from old.status
     and not (old.status = 'active' and new.status = 'completed' and coalesce(old.stage, 0) = 4) then
    raise exception 'Invalid status change: % -> %', old.status, new.status;
  end if;
  return new;
end $$;
commit;
