-- 検証専用: 本番の表の「形」だけを再現する(データなし)。本番には適用しない。
do $$
declare w text;
begin
  -- bigint系 (hcu, emergency)
  foreach w in array array['hcu','emergency'] loop
    execute format('create table public.%I (id bigint primary key, name text not null, position text not null default ''一般'', active boolean not null default true, display_order integer default 0, team varchar)', w||'_nurses');
    execute format('create table public.%I (id bigserial primary key, nurse_id bigint not null, year int not null, month int not null, day int not null, shift_type text not null, unique(nurse_id,year,month,day))', w||'_requests');
    execute format('create table public.%I (id bigserial primary key, nurse_id bigint not null, year int not null, month int not null, day int not null, shift text not null, unique(nurse_id,year,month,day))', w||'_schedules');
    execute format('create table public.%I (key text primary key, value text, updated_at timestamptz default now())', w||'_settings');
  end loop;
  alter table public.hcu_requests add foreign key (nurse_id) references public.hcu_nurses(id) on delete cascade;
  alter table public.hcu_schedules add foreign key (nurse_id) references public.hcu_nurses(id) on delete cascade;
  -- w4
  create table public.w4_nurses (id serial primary key, name text not null, position text not null default '一般', department text not null default '4W', active boolean default true, created_at timestamptz default now(), display_order int default 0, team varchar);
  create table public.w4_requests (id serial primary key, nurse_id int not null references public.w4_nurses(id) on delete cascade, year int not null, month int not null, day int not null, shift_type text not null, created_at timestamptz default now(), unique(nurse_id,year,month,day));
  create table public.w4_schedules (id serial primary key, nurse_id int not null references public.w4_nurses(id) on delete cascade, year int not null, month int not null, day int not null, shift text, created_at timestamptz default now(), unique(nurse_id,year,month,day));
  create table public.w4_prev_month_constraints (id serial primary key, nurse_id int not null references public.w4_nurses(id) on delete cascade, year int not null, month int not null, day_index int not null, shift text not null, created_at timestamptz default now());
  create table public.w4_settings (id serial primary key, key text not null unique, value text, updated_at timestamptz default now());
  -- jsonb系
  foreach w in array array['w3','e3','e4','f5','outpatient'] loop
    execute format('create table public.%I (id serial primary key, name text not null, position text not null default ''一般'', department text not null default ''X'', active boolean default true, display_order int default 0, created_at timestamptz default now(), team varchar)', w||'_nurses');
    execute format('create table public.%I (id serial primary key, nurse_id int not null, year int not null, month int not null, day int not null, shift_type text, created_at timestamptz default now(), unique(nurse_id,year,month,day))', w||'_requests');
    execute format('create table public.%I (id serial primary key, year int not null, month int not null, data jsonb not null, created_at timestamptz default now())', w||'_schedules');
    execute format('create table public.%I (id serial primary key, year int not null, month int not null, data jsonb not null, created_at timestamptz default now())', w||'_prev_month_constraints');
    execute format('create table public.%I (id serial primary key, key text not null unique, value jsonb, created_at timestamptz default now(), updated_at timestamptz default now())', w||'_settings');
  end loop;
  alter table public.outpatient_nurses add column job_type varchar default '看護師';
  foreach w in array array['hcu','emergency','w4','w3','e3','e4','f5','outpatient'] loop
    execute format('create table public.%I (id serial primary key, action text not null, user_type text not null default ''admin'', user_name text, nurse_id int, nurse_name text, year int, month int, day int, old_value text, new_value text, details text, created_at timestamptz default now())', w||'_audit_log');
  end loop;
  create table public.schedule_drafts (id serial primary key, ward varchar not null, year int not null, month int not null, name varchar not null, schedule_data jsonb not null, team_metrics jsonb, source varchar default 'team', created_at timestamp default now(), updated_at timestamp default now());
  create table public.pattern_choice_events (id uuid primary key default gen_random_uuid(), event_id uuid not null unique, created_at timestamptz not null default now(), ward text not null, target_year int not null, target_month int not null, generation_mode text not null, feature_version int not null default 1, blinded boolean not null default false, patterns jsonb not null, outcome text not null, adopted_true_index int, adopted_display_pos int, client_meta jsonb, badge_shown boolean);
end $$;
do $$ declare r record; begin
  for r in select tablename t from pg_tables where schemaname='public' loop
    execute format('alter table public.%I enable row level security', r.t);
    if r.t not in ('schedule_drafts','pattern_choice_events') then
      execute format('create policy "Allow all" on public.%I for all using (true) with check (true)', r.t);
    end if;
  end loop; end $$;
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
