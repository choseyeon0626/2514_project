-- Run this once in Supabase Dashboard > SQL Editor.
grant usage on schema public to anon, authenticated;

create table if not exists public.balance_cases (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 1 and 100),
  body text not null check (char_length(btrim(body)) between 1 and 200),
  case_type text not null default 'balance' check (case_type in ('balance', 'subjective')),
  choice_a text check (char_length(btrim(choice_a)) between 1 and 60),
  choice_b text check (char_length(btrim(choice_b)) between 1 and 60),
  created_at timestamptz not null default now()
);

-- Support open-ended concerns while keeping choices required for balance cases.
alter table public.balance_cases
  add column if not exists case_type text not null default 'balance';
alter table public.balance_cases alter column choice_a drop not null;
alter table public.balance_cases alter column choice_b drop not null;
alter table public.balance_cases
  drop constraint if exists balance_cases_case_type_check;
alter table public.balance_cases
  drop constraint if exists balance_cases_choice_a_check;
alter table public.balance_cases
  drop constraint if exists balance_cases_choice_b_check;
alter table public.balance_cases
  drop constraint if exists balance_cases_type_options_check;
alter table public.balance_cases
  add constraint balance_cases_case_type_check
  check (case_type in ('balance', 'subjective'));
alter table public.balance_cases
  add constraint balance_cases_type_options_check
  check (
    (case_type = 'subjective' and choice_a is null and choice_b is null)
    or
    (case_type = 'balance'
      and char_length(btrim(choice_a)) between 1 and 60
      and char_length(btrim(choice_b)) between 1 and 60)
  );

-- Widen titles to fit descriptive seed-game titles; safe to rerun.
alter table public.balance_cases
  drop constraint if exists balance_cases_title_check;
alter table public.balance_cases
  drop constraint if exists balance_cases_title_length;
alter table public.balance_cases
  add constraint balance_cases_title_length
  check (char_length(btrim(title)) between 1 and 100);

alter table public.balance_cases enable row level security;
revoke all on table public.balance_cases from anon, authenticated;
grant select, insert on table public.balance_cases to anon, authenticated;

drop policy if exists "Anyone can read balance cases" on public.balance_cases;
create policy "Anyone can read balance cases"
  on public.balance_cases for select to anon, authenticated using (true);

drop policy if exists "Anyone can submit a balance case" on public.balance_cases;
create policy "Anyone can submit a balance case"
  on public.balance_cases for insert to anon, authenticated
  with check (
    char_length(btrim(title)) between 1 and 100
    and char_length(btrim(body)) between 1 and 200
    and case_type in ('balance', 'subjective')
    and (
      (case_type = 'subjective' and choice_a is null and choice_b is null)
      or
      (case_type = 'balance'
        and char_length(btrim(choice_a)) between 1 and 60
        and char_length(btrim(choice_b)) between 1 and 60)
    )
  );

create table if not exists public.balance_replies (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references public.balance_cases(id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 500),
  created_at timestamptz not null default now()
);

alter table public.balance_replies enable row level security;
revoke all on table public.balance_replies from anon, authenticated;
grant select, insert on table public.balance_replies to anon, authenticated;

drop policy if exists "Anyone can read balance replies" on public.balance_replies;
create policy "Anyone can read balance replies"
  on public.balance_replies for select to anon, authenticated using (true);

drop policy if exists "Anyone can submit a reply to an active case" on public.balance_replies;
create policy "Anyone can submit a reply to an active case"
  on public.balance_replies for insert to anon, authenticated
  with check (
    char_length(btrim(body)) between 1 and 500
    and exists (
      select 1 from public.balance_cases as c
      where c.id = case_id and c.created_at + interval '24 hours' > now()
    )
  );

create table if not exists public.balance_votes (
  case_id text not null check (char_length(case_id) between 1 and 64),
  voter_id uuid not null,
  choice text not null check (choice in ('a', 'b')),
  created_at timestamptz not null default now(),
  primary key (case_id, voter_id)
);

alter table public.balance_votes enable row level security;
revoke all on table public.balance_votes from anon, authenticated;

create or replace function public.cast_balance_vote(
  p_case_id text,
  p_choice text,
  p_voter_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_case_id is null or char_length(p_case_id) not between 1 and 64 then
    raise exception 'Invalid case id';
  end if;
  if not exists (
    select 1 from public.balance_cases as c where c.id::text = p_case_id
  ) then
    raise exception 'Unknown balance case';
  end if;
  if p_choice is null or p_choice not in ('a', 'b') then
    raise exception 'Invalid choice';
  end if;
  if p_voter_id is null then
    raise exception 'Voter id is required';
  end if;

  insert into public.balance_votes (case_id, voter_id, choice)
  values (p_case_id, p_voter_id, p_choice)
  on conflict (case_id, voter_id)
  do nothing;

  if not found then
    raise exception 'Already voted for this balance case';
  end if;
end;
$$;

create or replace function public.get_balance_vote_totals()
returns table (case_id text, a_votes bigint, b_votes bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select
    v.case_id,
    count(*) filter (where v.choice = 'a') as a_votes,
    count(*) filter (where v.choice = 'b') as b_votes
  from public.balance_votes as v
  group by v.case_id;
$$;

revoke all on function public.cast_balance_vote(text, text, uuid) from public;
revoke all on function public.get_balance_vote_totals() from public;
grant execute on function public.cast_balance_vote(text, text, uuid) to anon, authenticated;
grant execute on function public.get_balance_vote_totals() to anon, authenticated;
