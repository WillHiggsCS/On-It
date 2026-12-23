-- Run FIRST. Only adds things, so the current app keeps working.
begin;

alter table public.jobs add column if not exists payment_intent_id text;
create unique index if not exists jobs_payment_intent_key on public.jobs (payment_intent_id);

-- Job details waiting for payment. Only the server can touch this table.
create table if not exists public.pending_jobs (
  payment_intent_id text primary key,
  user_id text not null,
  category text not null,
  address text not null,
  when_text text,
  details text,
  price numeric not null,
  service_fee numeric not null,
  amount numeric not null,
  created_at timestamptz not null default now()
);
alter table public.pending_jobs enable row level security;
revoke all on public.pending_jobs from public, anon, authenticated;
grant all on public.pending_jobs to service_role;

-- Turns a paid pending job into a real job. Safe to call more than once.
create or replace function public.finalize_job(p_payment_intent text)
returns void language sql security definer set search_path = public as $$
  with paid as (
    delete from pending_jobs where payment_intent_id = p_payment_intent returning *
  )
  insert into jobs (user_id, category, address, when_text, details,
                    price, service_fee, amount, status, payment_intent_id)
  select user_id, category, address, when_text, details,
         price, service_fee, amount, 'active', payment_intent_id
  from paid
  on conflict (payment_intent_id) do nothing;
$$;
revoke execute on function public.finalize_job(text) from public, anon, authenticated;
grant execute on function public.finalize_job(text) to service_role;

commit;
