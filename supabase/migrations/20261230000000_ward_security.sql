-- 勤務表アプリ 安全化 (v4.0.0)
-- 1トランザクションで適用すること。途中で失敗した場合は全体が取り消される。
set local lock_timeout = '10s';

-- ============================================================
-- 1. 非公開スキーマ (APIからは見えない)
-- ============================================================
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table private.config (
  key text primary key,
  value bytea not null
);
insert into private.config values ('code_pepper', extensions.gen_random_bytes(32));

create table private.accounts (
  id uuid primary key default gen_random_uuid(),
  ward text not null check (ward in ('hcu','emergency','w4','w3','e3','e4','f5','outpatient')),
  role text not null check (role in ('admin','staff')),
  nurse_id bigint,
  user_id uuid unique references auth.users(id) on delete set null, -- 初回ログイン時に作る
  secret_hash text not null,          -- admin: bcrypt / staff: HMAC-SHA256
  enabled boolean not null default true,
  must_change boolean not null default false,
  updated_at timestamptz not null default now(),
  check ((role = 'staff') = (nurse_id is not null))
);
create unique index accounts_admin_uq on private.accounts(ward) where role = 'admin';
create unique index accounts_staff_uq on private.accounts(ward, nurse_id) where role = 'staff';
create unique index accounts_code_uq on private.accounts(ward, secret_hash) where role = 'staff';

create table private.login_attempts (
  id bigint generated always as identity primary key,
  ward text not null,
  role text not null,
  ip text not null,
  at timestamptz not null default now()
);
create index login_attempts_ix on private.login_attempts(ward, role, at);

revoke all on all tables in schema private from public, anon, authenticated;
alter table private.config enable row level security;
alter table private.accounts enable row level security;
alter table private.login_attempts enable row level security;

-- ============================================================
-- 2. 勤務表の保存形式の修正 (3西・3東・4東・5階・外来)
-- ============================================================
do $$
declare w text; n bigint;
begin
  foreach w in array array['w3','e3','e4','f5','outpatient'] loop
    execute format('select count(*) from public.%I', w||'_schedules') into n;
    if n > 0 then raise exception '%_schedules is not empty', w; end if;
    execute format('alter table public.%I drop column data, add column nurse_id integer not null, add column day integer not null, add column shift text', w||'_schedules');
    execute format('alter table public.%I add constraint %I unique (nurse_id, year, month, day)', w||'_schedules', w||'_schedules_nurse_id_year_month_day_key');
  end loop;
  -- 職員を削除したとき、希望・勤務表も一緒に消えるようにする (hcu, w4 は設定済み)。
  -- 残っていると、同じ番号を引き継いだ新しい職員に前の人の希望が表示される。
  foreach w in array array['emergency','w3','e3','e4','f5','outpatient'] loop
    execute format('alter table public.%I add constraint %I foreign key (nurse_id) references public.%I(id) on delete cascade', w||'_requests', w||'_requests_nurse_id_fkey', w||'_nurses');
    execute format('alter table public.%I add constraint %I foreign key (nurse_id) references public.%I(id) on delete cascade', w||'_schedules', w||'_schedules_nurse_id_fkey', w||'_nurses');
  end loop;
end $$;

-- ============================================================
-- 3. 権限判定 (真実の源は private.accounts。JWTの中身は信用しない)
-- ============================================================
-- 有効なログインのアカウントを返す。強制ログアウト(auth.usersの削除)は即時に効く。
create function private.current_account()
returns private.accounts
language sql stable security definer set search_path = ''
as $$
  select a.* from private.accounts a
  where a.user_id = (select auth.uid())
    and a.enabled
    and exists (
      select 1 from auth.sessions s
      where s.user_id = a.user_id
        and s.id = nullif((select auth.jwt()) ->> 'session_id', '')::uuid
        and (s.not_after is null or s.not_after > now())
    )
    -- ログイン窓口(ward-auth)を通ったログインだけを認める。
    -- 本人が Supabase に直接パスワードを設定して入り直しても、何も見えない。
    and jsonb_typeof((select auth.jwt()) -> 'amr') = 'array'
    and (select bool_and(m ->> 'method' in ('otp', 'magiclink')) from jsonb_array_elements((select auth.jwt()) -> 'amr') m)
$$;

create function private.nurse_active(p_ward text, p_nurse_id bigint)
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare ok boolean;
begin
  if p_ward is null or p_ward not in ('hcu','emergency','w4','w3','e3','e4','f5','outpatient') then return false; end if;
  execute format('select coalesce(active, false) from public.%I where id = $1', p_ward || '_nurses') into ok using p_nurse_id;
  return coalesce(ok, false);
end $$;

create function private.ward_role(p_ward text)
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare a private.accounts;
begin
  a := private.current_account();
  if a.id is null or a.ward <> p_ward or a.must_change then return null; end if;
  if a.role = 'staff' and not private.nurse_active(a.ward, a.nurse_id) then return null; end if;
  return a.role;
end $$;

create function private.my_nurse_id(p_ward text)
returns bigint
language sql stable security definer set search_path = ''
as $$
  select case when private.ward_role(p_ward) = 'staff' then (private.current_account()).nurse_id end
$$;

create function private.my_admin_ward()
returns text
language sql stable security definer set search_path = ''
as $$
  select a.ward from private.current_account() a where private.ward_role(a.ward) = 'admin'
$$;

-- 変更履歴の「誰が」「いつ」は、送られてきた内容ではなくサーバーが決める
create function private.audit_stamp()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare a private.accounts; ward text := tg_argv[0];
begin
  a := private.current_account();
  if a.id is not null then
    new.user_type := a.role;
    if a.role = 'staff' then
      new.nurse_id := a.nurse_id;
      if new.action is distinct from 'request_change' then raise exception 'invalid action' using errcode = '22023'; end if;
      execute format('select name from public.%I where id = $1', ward || '_nurses') into new.nurse_name using a.nurse_id;
      new.user_name := new.nurse_name;
    end if;
  end if;
  new.created_at := now();
  new.action := left(new.action, 50);  new.user_name := left(new.user_name, 100); new.nurse_name := left(new.nurse_name, 100);
  new.old_value := left(new.old_value, 200); new.new_value := left(new.new_value, 200); new.details := left(new.details, 1000);
  return new;
end $$;

-- ============================================================
-- 4. 行ごとのアクセス制御
-- ============================================================
do $$
declare w text; k text; tbl text; p record;
begin
  -- 既存の「誰でも可」を全て外す
  for p in select tablename, policyname from pg_policies
           where schemaname = 'public'
             and (tablename ~ '^(hcu|emergency|w4|w3|e3|e4|f5|outpatient)_(nurses|requests|schedules|settings|audit_log|prev_month_constraints)$'
                  or tablename in ('schedule_drafts','pattern_choice_events'))
  loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;

  foreach w in array array['hcu','emergency','w4','w3','e3','e4','f5','outpatient'] loop
    foreach k in array array['nurses','requests','schedules','settings','audit_log','prev_month_constraints'] loop
      tbl := w || '_' || k;
      if to_regclass('public.' || tbl) is null then continue; end if;
      execute format('alter table public.%I enable row level security', tbl);
      execute format('revoke all on public.%I from public, anon, authenticated', tbl);
      execute format('grant select, insert, update, delete on public.%I to authenticated', tbl);
      execute format('create policy admin_all on public.%I for all to authenticated using ((select private.ward_role(%L)) = ''admin'') with check ((select private.ward_role(%L)) = ''admin'')', tbl, w, w);
    end loop;

    foreach k in array array['nurses','requests','schedules'] loop
      execute format('create policy staff_read on public.%I for select to authenticated using ((select private.ward_role(%L)) = ''staff'')', w||'_'||k, w);
    end loop;
    execute format('create policy staff_insert_own on public.%I for insert to authenticated with check (nurse_id = (select private.my_nurse_id(%L)))', w||'_requests', w);
    execute format('create policy staff_update_own on public.%I for update to authenticated using (nurse_id = (select private.my_nurse_id(%L))) with check (nurse_id = (select private.my_nurse_id(%L)))', w||'_requests', w, w);
    execute format('create policy staff_delete_own on public.%I for delete to authenticated using (nurse_id = (select private.my_nurse_id(%L)))', w||'_requests', w);
    execute format('create policy staff_read on public.%I for select to authenticated using ((select private.ward_role(%L)) = ''staff'' and key not in (''adminPassword'',''nightNgPairs'',''nurseShiftPrefs'') and key not like ''prevMonth-%%'')', w||'_settings', w);
    execute format('create policy staff_insert_own on public.%I for insert to authenticated with check (user_type = ''staff'' and nurse_id = (select private.my_nurse_id(%L)))', w||'_audit_log', w);
  end loop;

  -- 職員が書き込める2種類の表は、入れられる項目と値を絞る。
  -- 画面を通さずに直接送られても、番号・日時の偽装や異常な値を受け付けない。
  foreach w in array array['hcu','emergency','w4','w3','e3','e4','f5','outpatient'] loop
    tbl := w || '_requests';
    execute format('revoke insert, update on public.%I from authenticated', tbl);
    execute format('grant insert (nurse_id, year, month, day, shift_type), update (nurse_id, year, month, day, shift_type) on public.%I to authenticated', tbl);
    execute format('alter table public.%I add constraint %I check (year between 2020 and 2100 and month between 0 and 11 and day between 1 and 31 and shift_type is not null and char_length(shift_type) between 1 and 20) not valid', tbl, tbl || '_valid');
    tbl := w || '_audit_log';
    execute format('revoke insert, update on public.%I from authenticated', tbl);
    execute format('grant insert (action, user_type, user_name, nurse_id, nurse_name, year, month, day, old_value, new_value, details) on public.%I to authenticated', tbl);
    execute format('create trigger audit_stamp before insert on public.%I for each row execute function private.audit_stamp(%L)', tbl, w);
  end loop;

  foreach tbl in array array['schedule_drafts','pattern_choice_events'] loop
    execute format('alter table public.%I enable row level security', tbl);
    execute format('revoke all on public.%I from public, anon, authenticated', tbl);
    execute format('grant select, insert, update, delete on public.%I to authenticated', tbl);
    execute format('create policy admin_all on public.%I for all to authenticated using (ward::text = (select private.my_admin_ward())) with check (ward::text = (select private.my_admin_ward()))', tbl);
  end loop;
end $$;

revoke all on all sequences in schema public from public, anon;
-- 今後作る表・関数も、明示的に許可しない限り外部から使えないようにする
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from public, anon, authenticated;
alter default privileges for role postgres revoke execute on functions from public;

-- 不要になった平文パスワードを、外部から読めない場所へ移す(画面・APIからは誰も読めない)。
-- 新しいログインが安定したら  drop table private.retired_settings;  で消す。
create table private.retired_settings (ward text not null, key text not null, value text, retired_at timestamptz not null default now());
alter table private.retired_settings enable row level security;
revoke all on private.retired_settings from public, anon, authenticated;
do $$ declare w text; begin
  foreach w in array array['hcu','emergency','w4','w3','e3','e4','f5','outpatient'] loop
    execute format('insert into private.retired_settings(ward, key, value) select %L, key, value::text from public.%I where key = ''adminPassword''', w, w||'_settings');
    execute format('delete from public.%I where key = ''adminPassword''', w||'_settings');
  end loop; end $$;

-- ============================================================
-- 5. ログイン (service_role = Edge Function だけが実行できる)
-- ============================================================
create function private.hash_code(p_ward text, p_code text)
returns text
language sql stable security definer set search_path = ''
as $$
  select encode(extensions.hmac(convert_to(p_ward || ':' || p_code, 'UTF8'), (select value from private.config where key = 'code_pepper'), 'sha256'), 'hex')
$$;

-- 戻り値: {status:'ok', account_id, user_id|null, nurse_id|null, must_change} / {status:'invalid'|'locked'}
create function public.auth_verify_login(p_ward text, p_role text, p_secret text, p_ip text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  a private.accounts;
  ok boolean := false;
  v_ip text := left(coalesce(nullif(p_ip, ''), 'unknown'), 64);
  n_ip int; n_ward int;
begin
  if p_ward is null or p_ward not in ('hcu','emergency','w4','w3','e3','e4','f5','outpatient')
     or p_role is null or p_role not in ('admin','staff') or p_secret is null or length(p_secret) > 200 then
    return jsonb_build_object('status', 'invalid');
  end if;
  -- 同時に大量に試しても回数制限をすり抜けられないよう、部署・種別ごとに直列化する
  perform pg_advisory_xact_lock(hashtext('ward-login:' || p_ward || ':' || p_role));
  delete from private.login_attempts where at < now() - interval '1 day';

  select count(*) filter (where ip = v_ip and at > now() - interval '15 minutes'),
         count(*) filter (where at > now() - interval '1 hour')
    into n_ip, n_ward
    from private.login_attempts where ward = p_ward and role = p_role;
  -- 院内は全員が同じIPに見えるため、職員は少し緩める(番号は1億通り)
  if n_ip >= (case p_role when 'admin' then 10 else 20 end)
     or n_ward >= (case p_role when 'admin' then 50 else 100 end) then
    return jsonb_build_object('status', 'locked');
  end if;

  if p_role = 'admin' then
    select * into a from private.accounts where ward = p_ward and role = 'admin' and enabled;
    -- アカウントが無い場合も同じ計算をして、応答時間で有無が分からないようにする
    ok := extensions.crypt(p_secret, coalesce(a.secret_hash, '$2a$12$abcdefghijklmnopqrstuuPVZ0sYkYQ5yG3hC3zq0m0m1m2m3m4m5')) = a.secret_hash;
  else
    select * into a from private.accounts
     where ward = p_ward and role = 'staff' and enabled and secret_hash = private.hash_code(p_ward, p_secret);
    ok := a.id is not null and private.nurse_active(p_ward, a.nurse_id);
  end if;

  if not coalesce(ok, false) then
    insert into private.login_attempts(ward, role, ip) values (p_ward, p_role, v_ip);
    return jsonb_build_object('status', 'invalid');
  end if;
  -- 職員は、成功しても回数を戻さない。戻すと、自分の番号を挟みながら同僚の番号を試し続けられる。
  if p_role = 'admin' then
    delete from private.login_attempts where ward = p_ward and role = p_role and ip = v_ip;
  end if;
  return jsonb_build_object('status', 'ok', 'account_id', a.id, 'user_id', a.user_id, 'nurse_id', a.nurse_id, 'must_change', a.must_change);
end $$;

-- 初回ログイン時に作った認証ユーザーを結び付ける。
-- p_secret_check: 番号の再発行と同時に起きた場合に、古い番号のログインを結び付けない。
create function public.auth_attach_user(p_account_id uuid, p_user_id uuid, p_ward text, p_role text, p_secret text)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare a private.accounts; ok boolean;
begin
  select * into a from private.accounts where id = p_account_id and ward = p_ward and role = p_role and enabled for update;
  if a.id is null then return null; end if;
  if p_role = 'admin' then ok := extensions.crypt(p_secret, a.secret_hash) = a.secret_hash;
  else ok := a.secret_hash = private.hash_code(p_ward, p_secret); end if;
  if not ok then return null; end if;
  if a.user_id is null then
    update private.accounts set user_id = p_user_id where id = a.id;
    return p_user_id;
  end if;
  return a.user_id; -- 同時ログインで先に作られていた場合はそちらを使う
end $$;

-- ============================================================
-- 6. ログイン後の操作
-- ============================================================
create function public.whoami()
returns table(ward text, role text, nurse_id bigint, must_change boolean)
language sql stable security definer set search_path = ''
as $$
  select a.ward, a.role, a.nurse_id, a.must_change from private.current_account() a
  where a.id is not null and (a.role = 'admin' or private.nurse_active(a.ward, a.nurse_id))
$$;

-- ログイン中の全端末を切る。認証ユーザーごと消すので、本人が別途設定した
-- パスワード等も残らない。次回ログイン時に新しいユーザーが作られる。
create function private.drop_auth_user(p_user_id uuid)
returns void
language sql security definer set search_path = ''
as $$ delete from auth.users where id = p_user_id $$;

create function public.change_admin_password(p_ward text, p_current text, p_next text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare a private.accounts; n int;
begin
  a := private.current_account();
  if a.id is null or a.role <> 'admin' or a.ward is distinct from p_ward then
    return jsonb_build_object('error', 'forbidden');
  end if;
  perform pg_advisory_xact_lock(hashtext('ward-login:' || a.ward || ':admin'));
  select count(*) into n from private.login_attempts where ward = a.ward and role = 'admin' and ip = 'change' and at > now() - interval '15 minutes';
  if n >= 10 then return jsonb_build_object('error', 'locked'); end if;
  -- ロック待ちの間に変わった可能性があるため読み直す
  select * into a from private.accounts where id = a.id for update;
  if p_current is null or length(p_current) > 200 or extensions.crypt(p_current, a.secret_hash) <> a.secret_hash then
    insert into private.login_attempts(ward, role, ip) values (a.ward, 'admin', 'change');
    return jsonb_build_object('error', 'invalid');
  end if;
  -- bcrypt は72バイトまでしか見ないため、超える長さは断る
  if p_next is null or length(p_next) < 10 or octet_length(p_next) > 72 or p_next = p_current
     or lower(p_next) ~ '^(.)\1*$' or lower(p_next) ~ '(admin123|password|12345678|kyoaikai)' then
    return jsonb_build_object('error', 'weak_password');
  end if;
  update private.accounts set secret_hash = extensions.crypt(p_next, extensions.gen_salt('bf', 12)), must_change = false, user_id = null, updated_at = now() where id = a.id;
  if a.user_id is not null then perform private.drop_auth_user(a.user_id); end if;
  return jsonb_build_object('ok', true);
end $$;

-- 偏りのない8桁の乱数
create function private.random_code()
returns text
language plpgsql volatile set search_path = ''
as $$
declare b bytea; v bigint;
begin
  loop
    b := extensions.gen_random_bytes(4);
    v := get_byte(b,0)::bigint*16777216 + get_byte(b,1)*65536 + get_byte(b,2)*256 + get_byte(b,3);
    exit when v < 4200000000; -- 1億の倍数で切る
  end loop;
  return lpad((v % 100000000)::text, 8, '0');
end $$;

create function public.issue_staff_codes(p_ward text, p_nurse_ids bigint[])
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare nid bigint; code text; h text; old_user uuid; res jsonb := '[]'::jsonb;
begin
  if private.ward_role(p_ward) is distinct from 'admin' then return jsonb_build_object('error', 'forbidden'); end if;
  if p_nurse_ids is null or cardinality(p_nurse_ids) not between 1 and 100 then return jsonb_build_object('error', 'bad_request'); end if;
  perform pg_advisory_xact_lock(hashtext('ward-issue:' || p_ward));
  for nid in select distinct unnest(p_nurse_ids) loop
    if not private.nurse_active(p_ward, nid) then continue; end if;
    loop
      code := private.random_code();
      h := private.hash_code(p_ward, code);
      exit when not exists (select 1 from private.accounts where ward = p_ward and secret_hash = h);
    end loop;
    select user_id into old_user from private.accounts where ward = p_ward and role = 'staff' and nurse_id = nid;
    insert into private.accounts(ward, role, nurse_id, secret_hash) values (p_ward, 'staff', nid, h)
      on conflict (ward, nurse_id) where role = 'staff'
      do update set secret_hash = excluded.secret_hash, enabled = true, user_id = null, updated_at = now();
    if old_user is not null then perform private.drop_auth_user(old_user); end if;
    res := res || jsonb_build_object('nurse_id', nid, 'code', code);
  end loop;
  return jsonb_build_object('codes', res);
end $$;

create function private.remove_staff_account(p_ward text, p_nurse_id bigint)
returns void
language plpgsql security definer set search_path = ''
as $$
declare u uuid;
begin
  delete from private.accounts where ward = p_ward and role = 'staff' and nurse_id = p_nurse_id returning user_id into u;
  if u is not null then perform private.drop_auth_user(u); end if;
end $$;

create function public.revoke_staff_code(p_ward text, p_nurse_id bigint)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
begin
  if private.ward_role(p_ward) is distinct from 'admin' then return jsonb_build_object('error', 'forbidden'); end if;
  perform private.remove_staff_account(p_ward, p_nurse_id);
  return jsonb_build_object('ok', true);
end $$;

-- 発行済みの職員の一覧 (番号そのものは返さない)
create function public.issued_staff(p_ward text)
returns setof bigint
language sql stable security definer set search_path = ''
as $$
  select a.nurse_id from private.accounts a
  where a.ward = p_ward and a.role = 'staff' and a.enabled and private.ward_role(p_ward) = 'admin'
$$;

-- 職員の削除・無効化で、番号とログインを自動的に無効にする。
-- (画面側の処理漏れや、職員番号の再利用で前の人の番号が生き返るのを防ぐ)
create function private.on_nurse_gone()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'DELETE' or (old.id is distinct from new.id) or not coalesce(new.active, false) then
    perform private.remove_staff_account(tg_argv[0], old.id);
  end if;
  return null;
end $$;
do $$ declare w text; begin
  foreach w in array array['hcu','emergency','w4','w3','e3','e4','f5','outpatient'] loop
    execute format('create trigger revoke_code_on_nurse_gone after delete or update of id, active on public.%I for each row execute function private.on_nurse_gone(%L)', w||'_nurses', w);
  end loop; end $$;

-- settings.value は部署により text / jsonb(中に文字列) が混在する。どちらも中身の文字列にそろえる。
create function private.setting_text(p_ward text, p_key text)
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare v text;
begin
  if p_ward is null or p_ward not in ('hcu','emergency','w4','w3','e3','e4','f5','outpatient') then return null; end if;
  execute format('select to_jsonb(value) #>> ''{}'' from public.%I where key = $1', p_ward || '_settings') into v using p_key;
  return v;
end $$;

create function public.my_shift_prefs(p_ward text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare nid bigint; v jsonb;
begin
  nid := private.my_nurse_id(p_ward);
  if nid is null then return '{}'::jsonb; end if;
  v := private.setting_text(p_ward, 'nurseShiftPrefs')::jsonb -> nid::text;
  return case when v is null then '{}'::jsonb else jsonb_build_object(nid::text, v) end;
end $$;

create function public.my_prev_month(p_ward text, p_key text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare nid bigint; v jsonb;
begin
  nid := private.my_nurse_id(p_ward);
  if nid is null or p_key !~ '^prevMonth-\d{4}-\d{1,2}$' then return null; end if;
  v := private.setting_text(p_ward, p_key)::jsonb -> 'data' -> nid::text;
  return case when v is null then null else jsonb_build_object('data', jsonb_build_object(nid::text, v)) end;
end $$;

-- 勤務表の保存: 1回の処理で入れ替える。途中で失敗したら元の勤務表が残る。
create function public.save_month_schedule(p_ward text, p_year int, p_month int, p_rows jsonb)
returns int
language plpgsql security invoker set search_path = ''
as $$
declare n int; tbl text;
begin
  if private.ward_role(p_ward) is distinct from 'admin' then raise exception 'forbidden' using errcode = '42501'; end if;
  -- month は画面側の都合で 0〜11
  if p_year is null or p_year not between 2020 and 2100 or p_month is null or p_month not between 0 and 11
     or p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 6200 then
    raise exception 'bad_request' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_rows) as r(nurse_id bigint, day int, shift text)
             where r.nurse_id is null or r.day is null or r.day not between 1 and 31 or r.shift is null or length(r.shift) not between 1 and 20) then
    raise exception 'bad_request' using errcode = '22023';
  end if;
  tbl := p_ward || '_schedules';
  perform pg_advisory_xact_lock(hashtext('ward-schedule:' || p_ward || ':' || p_year || ':' || p_month));
  execute format('delete from public.%I where year = $1 and month = $2', tbl) using p_year, p_month;
  -- 既に削除された職員の行は保存しない(古い版を復元したとき)
  execute format('insert into public.%I (nurse_id, year, month, day, shift)
                  select r.nurse_id, $1, $2, r.day, r.shift
                  from jsonb_to_recordset($3) as r(nurse_id bigint, day int, shift text)
                  where exists (select 1 from public.%I n where n.id = r.nurse_id)', tbl, p_ward || '_nurses')
    using p_year, p_month, p_rows;
  get diagnostics n = row_count;
  return n;
end $$;

-- 師長の仮パスワードを作る。SQL Editor から  select private.reset_admin_password('hcu');  で使う。
-- 戻り値の仮パスワードは1回しか表示されない。
create function private.reset_admin_password(p_ward text)
returns text
language plpgsql security definer set search_path = ''
as $$
declare pw text := ''; b bytea; i int; old_user uuid;
  chars constant text := 'abcdefghjkmnpqrstuvwxyz23456789AB'; -- 33字のうち先頭32字だけ使う(読み間違えやすい字は除く)
begin
  b := extensions.gen_random_bytes(14);
  for i in 0..13 loop pw := pw || substr(chars, (get_byte(b, i) % 32) + 1, 1); end loop;
  select user_id into old_user from private.accounts where ward = p_ward and role = 'admin';
  insert into private.accounts(ward, role, secret_hash, must_change) values (p_ward, 'admin', extensions.crypt(pw, extensions.gen_salt('bf', 12)), true)
    on conflict (ward) where role = 'admin'
    do update set secret_hash = excluded.secret_hash, must_change = true, enabled = true, user_id = null, updated_at = now();
  if old_user is not null then perform private.drop_auth_user(old_user); end if;
  delete from private.login_attempts where ward = p_ward and role = 'admin';
  return pw;
end $$;

-- ============================================================
-- 7. 関数の実行権限 (既定では誰も実行できない)
-- ============================================================
revoke execute on all functions in schema private from public, anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;
grant usage on schema private to authenticated;
grant execute on function private.ward_role(text), private.my_nurse_id(text), private.my_admin_ward() to authenticated;
grant execute on function public.whoami(), public.my_shift_prefs(text), public.my_prev_month(text, text),
  public.save_month_schedule(text, int, int, jsonb), public.change_admin_password(text, text, text),
  public.issue_staff_codes(text, bigint[]), public.revoke_staff_code(text, bigint), public.issued_staff(text) to authenticated;
grant execute on function public.auth_verify_login(text, text, text, text), public.auth_attach_user(uuid, uuid, text, text, text) to service_role;
