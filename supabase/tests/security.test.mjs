// 使い方: supabase start の後  node --test supabase/tests/security.test.mjs
// 氏名はすべて架空。ローカルの検証環境でだけ動かす。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createClient } from '@supabase/supabase-js';
const env = JSON.parse(execFileSync('npx', ['supabase', 'status', '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
const URL_ = env.API_URL, ANON = env.ANON_KEY;
assert.match(URL_, /127\.0\.0\.1|localhost/);
const sql = (q) => execFileSync('psql', [env.DB_URL, '-qAtX', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const anon = createClient(URL_, ANON, opts);
let ipn = 0;
const call = async (body, h = {}) => {
  const r = await fetch(process.env.WARD_AUTH_URL ?? `${URL_}/functions/v1/ward-auth`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: ANON, 'cf-connecting-ip': `10.0.0.${++ipn}`, ...h }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json(), headers: r.headers };
};
const as = (t) => createClient(URL_, ANON, { ...opts, global: { headers: { Authorization: `Bearer ${t}` } } });
const WARDS = ['hcu', 'emergency', 'w4', 'w3', 'e3', 'e4', 'f5', 'outpatient'];
const PW = 'sakura-Mado-2027';
const adminTok = {}, codes = {};

test('準備: 架空の職員と仮パスワード', async () => {
  sql('truncate private.login_attempts, private.accounts; delete from auth.users;');
  for (const w of WARDS) {
    sql(`truncate public.${w}_nurses cascade; truncate public.${w}_settings, public.${w}_audit_log;
      insert into public.${w}_nurses(id,name,position,active,display_order) values (1,'試験一郎','師長',true,0),(2,'試験二子','一般',true,1),(3,'試験三太','一般',true,2),(4,'退職四郎','一般',false,3);
      insert into public.${w}_requests(nurse_id,year,month,day,shift_type) values (1,2026,11,5,'休'),(2,2026,11,6,'有');
      insert into public.${w}_schedules(nurse_id,year,month,day,shift) values (1,2026,11,1,'日'),(2,2026,11,1,'夜');`);
    const val = (o) => `to_json($q$${JSON.stringify(o)}$q$::text)`; // jsonb列には「文字列」として入っている
    const j = ['w3', 'e3', 'e4', 'f5', 'outpatient'].includes(w);
    const lit = (o) => j ? `${val(o)}::jsonb` : `$q$${JSON.stringify(o)}$q$`;
    sql(`insert into public.${w}_settings(key,value) values ('nurseShiftPrefs',${lit({ 1: { maxRequests: 1 }, 2: { maxRequests: 5 } })}),('nightNgPairs',${lit([[1, 2]])}),('requestDeadline',${lit({ day: 14 })}),('prevMonth-2026-11',${lit({ data: { 1: ['日'], 2: ['夜'] }, constraints: {} })})`);
  }
});

test('未ログインでは全ての表・関数が使えない', async () => {
  const tables = sql("select tablename from pg_tables where schemaname='public'").split('\n');
  assert.ok(tables.length >= 48);
  for (const t of tables) {
    const r = await anon.from(t).select('*').limit(1);
    assert.ok(r.error, `${t} が読めてしまう`);
    const d = await anon.from(t).delete().gte('id', 0);
    assert.ok(d.error, `${t} が消せてしまう`);
  }
  for (const [f, a] of [['whoami', {}], ['my_shift_prefs', { p_ward: 'hcu' }], ['save_month_schedule', { p_ward: 'hcu', p_year: 2026, p_month: 1, p_rows: [] }], ['issue_staff_codes', { p_ward: 'hcu', p_nurse_ids: [1] }], ['auth_verify_login', { p_ward: 'hcu', p_role: 'admin', p_secret: 'x', p_ip: '1' }], ['auth_attach_user', { p_account_id: crypto.randomUUID(), p_user_id: crypto.randomUUID(), p_ward: 'hcu', p_role: 'admin', p_secret: 'x' }]])
    assert.ok((await anon.rpc(f, a)).error, f);
  assert.ok((await createClient(URL_, ANON, { ...opts, db: { schema: 'private' } }).from('accounts').select('*')).error);
});

test('師長: 仮パスワードでは何も見えず、変更後に使える', async () => {
  for (const w of WARDS) {
    const tmp = sql(`select private.reset_admin_password('${w}')`);
    assert.equal(tmp.length, 14);
    const l = await call({ action: 'login_admin', ward: w, password: tmp });
    assert.equal(l.status, 200); assert.equal(l.body.must_change, true);
    const c = as(l.body.access_token);
    assert.equal((await c.from(`${w}_nurses`).select('*')).data.length, 0);
    assert.equal((await c.rpc('issue_staff_codes', { p_ward: w, p_nurse_ids: [1] })).data.error, 'forbidden');
    assert.equal((await c.rpc('whoami')).data[0].must_change, true);
    assert.equal((await c.rpc('change_admin_password', { p_ward: w, p_current: tmp, p_next: 'short' })).data.error, 'weak_password');
    assert.equal((await c.rpc('change_admin_password', { p_ward: w, p_current: 'chigau', p_next: PW })).data.error, 'invalid');
    assert.equal((await c.rpc('change_admin_password', { p_ward: w, p_current: tmp, p_next: PW })).data.ok, true);
    assert.equal((await c.rpc('whoami')).data.length, 0, '古いログインは切れる');
    assert.equal((await call({ action: 'login_admin', ward: w, password: tmp })).status, 401);
    const l2 = await call({ action: 'login_admin', ward: w, password: PW });
    assert.equal(l2.body.must_change, false);
    adminTok[w] = l2.body.access_token;
  }
});

test('師長: 自部署は全て操作でき、他部署は何もできない', async () => {
  for (const w of WARDS) {
    const c = as(adminTok[w]);
    for (const o of WARDS) for (const k of ['nurses', 'requests', 'schedules', 'settings', 'audit_log']) {
      const r = await c.from(`${o}_${k}`).select('*');
      assert.equal(r.error, null);
      if (o !== w) assert.equal(r.data.length, 0, `${w}→${o}_${k}`);
      else if (k === 'nurses') assert.equal(r.data.length, 4);
    }
    const o = WARDS[(WARDS.indexOf(w) + 1) % 8];
    assert.ok((await c.from(`${o}_nurses`).insert({ id: 90, name: 'x' })).error);
    assert.ok((await c.rpc('save_month_schedule', { p_ward: o, p_year: 2026, p_month: 11, p_rows: [] })).error);
    assert.equal((await c.rpc('issue_staff_codes', { p_ward: o, p_nurse_ids: [1] })).data.error, 'forbidden');
    assert.equal((await c.from(`${w}_settings`).upsert({ key: 'generateConfig', value: '{"a":1}', updated_at: new Date().toISOString() }, { onConflict: 'key' })).error, null);
    assert.equal((await c.from(`${w}_settings`).select('value').eq('key', 'generateConfig').single()).data.value, '{"a":1}');
    assert.equal((await c.from('schedule_drafts').insert({ ward: w, year: 2026, month: 1, name: 'n', schedule_data: {} })).error, null);
    assert.ok((await c.from('schedule_drafts').insert({ ward: o, year: 2026, month: 1, name: 'n', schedule_data: {} })).error);
  }
});

test('勤務表の保存: 置き換え・途中失敗で元が残る', async () => {
  for (const w of WARDS) {
    const c = as(adminTok[w]);
    const save = (rows) => c.rpc('save_month_schedule', { p_ward: w, p_year: 2026, p_month: 11, p_rows: rows });
    const read = async () => (await c.from(`${w}_schedules`).select('nurse_id,day,shift').eq('year', 2026).eq('month', 11).order('nurse_id').order('day')).data;
    assert.equal((await save([{ nurse_id: 1, day: 1, shift: '夜' }, { nurse_id: 1, day: 2, shift: '明' }, { nurse_id: 999, day: 1, shift: '日' }])).data, 2);
    const before = await read();
    assert.equal(before.length, 2);
    assert.ok((await save([{ nurse_id: 2, day: 1, shift: '日' }, { nurse_id: 2, day: 1, shift: '夜' }])).error, '重複は失敗');
    assert.ok((await save([{ nurse_id: 2, day: 40, shift: '日' }])).error);
    assert.deepEqual(await read(), before);
  }
});

test('番号の発行と職員ログイン', async () => {
  for (const w of WARDS) {
    const c = as(adminTok[w]);
    const r = (await c.rpc('issue_staff_codes', { p_ward: w, p_nurse_ids: [1, 2, 3, 4, 555] })).data.codes;
    assert.deepEqual(r.map((x) => x.nurse_id).sort(), [1, 2, 3], '退職者・不明な番号には発行しない');
    r.forEach((x) => assert.match(x.code, /^\d{8}$/));
    assert.equal(new Set(r.map((x) => x.code)).size, 3);
    codes[w] = Object.fromEntries(r.map((x) => [x.nurse_id, x.code]));
    assert.deepEqual((await c.rpc('issued_staff', { p_ward: w })).data.sort(), [1, 2, 3]);
  }
  assert.equal(sql(`select count(*) from private.accounts where secret_hash like '%${codes.hcu[1]}%'`), '0');
  // 他部署では使えない
  assert.equal((await call({ action: 'login_staff', ward: 'w4', code: codes.hcu[1] })).status, 401);
});

test('職員: 自分の希望だけ書ける。秘密の設定は見えない', async () => {
  for (const w of WARDS) {
    const l = await call({ action: 'login_staff', ward: w, code: codes[w][2] });
    assert.equal(l.status, 200); assert.equal(l.body.nurse_id, 2);
    const c = as(l.body.access_token), o = WARDS[(WARDS.indexOf(w) + 1) % 8];
    assert.equal((await c.from(`${w}_nurses`).select('*')).data.length, 4);
    assert.equal((await c.from(`${o}_nurses`).select('*')).data.length, 0);
    assert.equal((await c.from(`${w}_requests`).upsert({ nurse_id: 2, year: 2026, month: 11, day: 10, shift_type: '休' }, { onConflict: 'nurse_id,year,month,day' })).error, null);
    assert.equal((await c.from(`${w}_requests`).upsert({ nurse_id: 2, year: 2026, month: 11, day: 10, shift_type: '有' }, { onConflict: 'nurse_id,year,month,day' })).error, null);
    assert.ok((await c.from(`${w}_requests`).upsert({ nurse_id: 1, year: 2026, month: 11, day: 5, shift_type: '日' }, { onConflict: 'nurse_id,year,month,day' })).error);
    assert.equal((await c.from(`${w}_requests`).delete().eq('nurse_id', 1).select()).data.length, 0);
    assert.ok((await c.from(`${w}_requests`).update({ nurse_id: 1 }).eq('nurse_id', 2)).error, '他人への付け替え');
    assert.equal((await c.from(`${w}_requests`).delete().eq('nurse_id', 2).eq('day', 10).select()).data.length, 1);
    assert.equal((await c.from(`${w}_schedules`).update({ shift: '休' }).gte('id', 0).select()).data.length, 0);
    assert.equal((await c.from(`${w}_nurses`).update({ name: 'x' }).gte('id', 0).select()).data.length, 0);
    assert.equal((await c.from(`${w}_nurses`).delete().gte('id', 0).select()).data.length, 0);
    assert.ok((await c.rpc('save_month_schedule', { p_ward: w, p_year: 2026, p_month: 11, p_rows: [] })).error);
    assert.equal((await c.rpc('issue_staff_codes', { p_ward: w, p_nurse_ids: [1] })).data.error, 'forbidden');
    assert.equal((await c.rpc('revoke_staff_code', { p_ward: w, p_nurse_id: 1 })).data.error, 'forbidden');
    assert.equal((await c.rpc('issued_staff', { p_ward: w })).data.length, 0);
    assert.equal((await c.rpc('change_admin_password', { p_ward: w, p_current: PW, p_next: 'nottori-suru-99' })).data.error, 'forbidden');
    const keys = (await c.from(`${w}_settings`).select('key')).data.map((x) => x.key).sort();
    assert.deepEqual(keys, ['generateConfig', 'requestDeadline']);
    assert.deepEqual((await c.rpc('my_shift_prefs', { p_ward: w })).data, { 2: { maxRequests: 5 } });
    assert.deepEqual((await c.rpc('my_prev_month', { p_ward: w, p_key: 'prevMonth-2026-11' })).data, { data: { 2: ['夜'] } });
    assert.equal((await c.rpc('my_prev_month', { p_ward: w, p_key: 'nightNgPairs' })).data, null);
    const log = { action: 'request_change', user_type: 'staff', nurse_id: 2 };
    assert.equal((await c.from(`${w}_audit_log`).insert(log)).error, null);
    // 名義を偽っても、サーバーが本人の名前に直す。日時は送れない
    assert.equal((await c.from(`${w}_audit_log`).insert({ ...log, user_type: 'admin', nurse_id: 1, user_name: '別人', nurse_name: '別人', details: 'x'.repeat(5000) })).error, null);
    assert.equal(sql(`select distinct user_type||nurse_id||user_name||nurse_name from public.${w}_audit_log`), 'staff2試験二子試験二子');
    assert.equal(sql(`select max(length(details)) from public.${w}_audit_log`), '1000');
    assert.ok((await c.from(`${w}_audit_log`).insert({ ...log, created_at: '2020-01-01' })).error);
    assert.ok((await c.from(`${w}_audit_log`).insert({ ...log, action: 'schedule_generate' })).error);
    const req = { nurse_id: 2, year: 2026, month: 11, day: 20, shift_type: '休' };
    for (const bad of [{ day: 99 }, { day: 0 }, { month: 12 }, { month: -1 }, { year: 9999 }, { shift_type: 'x'.repeat(21) }, { shift_type: '' }, { shift_type: null }, { id: 2000000000 }, { created_at: '2020-01-01' }])
      assert.ok((await c.from(`${w}_requests`).insert({ ...req, ...bad })).error, JSON.stringify(bad));
    assert.equal((await c.from(`${w}_audit_log`).select('*')).data.length, 0);
    assert.equal((await c.from('schedule_drafts').select('*')).data.length, 0);
  }
});

test('再発行・無効化・退職・削除で、古い番号とログインが即時に切れる', async () => {
  const w = 'e3', a = as(adminTok[w]);
  const login = async (code) => call({ action: 'login_staff', ward: w, code });
  const rows = async (t) => (await as(t).from(`${w}_nurses`).select('id')).data?.length ?? 0;
  let l = await login(codes[w][2]);
  // 本人が裏でパスワードを設定しても、再発行後は使えない
  const me = createClient(URL_, ANON, opts);
  await me.auth.setSession({ access_token: l.body.access_token, refresh_token: l.body.refresh_token });
  const email = (await me.auth.getUser()).data.user.email;
  await me.auth.updateUser({ password: 'uraguchi-12345' });
  const nc = (await a.rpc('issue_staff_codes', { p_ward: w, p_nurse_ids: [2] })).data.codes[0].code;
  assert.equal(await rows(l.body.access_token), 0);
  assert.equal((await login(codes[w][2])).status, 401);
  assert.ok((await anon.auth.signInWithPassword({ email, password: 'uraguchi-12345' })).error);
  assert.ok((await me.auth.refreshSession({ refresh_token: l.body.refresh_token })).error);
  l = await login(nc); assert.equal(await rows(l.body.access_token), 4);
  await a.rpc('revoke_staff_code', { p_ward: w, p_nurse_id: 2 });
  assert.equal(await rows(l.body.access_token), 0); assert.equal((await login(nc)).status, 401);
  // 退職
  l = await login(codes[w][3]); assert.equal(l.status, 200);
  await a.from(`${w}_nurses`).update({ active: false }).eq('id', 3);
  assert.equal(await rows(l.body.access_token), 0);
  await a.from(`${w}_nurses`).update({ active: true }).eq('id', 3);
  assert.equal((await login(codes[w][3])).status, 401, '復職しても古い番号は生き返らない');
  // 削除 → 同じ番号の再利用
  l = await login(codes[w][1]); assert.equal(l.status, 200);
  await a.from(`${w}_nurses`).delete().eq('id', 1);
  await a.from(`${w}_nurses`).insert({ id: 1, name: '新人花子' });
  assert.equal((await login(codes[w][1])).status, 401);
  assert.equal(await rows(l.body.access_token), 0);
  assert.equal((await a.from(`${w}_requests`).select('*').eq('nurse_id', 1)).data.length, 0, '前の人の希望が残らない');
});

test('普通の編集(名前・並び順)では番号は切れない', async () => {
  const a = as(adminTok.w4);
  const n = (await a.from('w4_nurses').select('*').eq('id', 1).single()).data;
  await a.from('w4_nurses').upsert({ ...n, display_order: 9 }, { onConflict: 'id' });
  assert.equal((await call({ action: 'login_staff', ward: 'w4', code: codes.w4[1] })).status, 200);
});

test('自分でパスワードを設定して入り直しても、何も見えない', async () => {
  const code = (await as(adminTok.w3).rpc('issue_staff_codes', { p_ward: 'w3', p_nurse_ids: [2] })).data.codes[0].code;
  const l = await call({ action: 'login_staff', ward: 'w3', code });
  const c = createClient(URL_, ANON, opts);
  await c.auth.setSession({ access_token: l.body.access_token, refresh_token: l.body.refresh_token });
  const { data } = await c.auth.getUser();
  await c.auth.updateUser({ password: 'kage-no-password-1' });
  const d = createClient(URL_, ANON, opts);
  const s = await d.auth.signInWithPassword({ email: data.user.email, password: 'kage-no-password-1' });
  if (s.data.session) {
    assert.equal((await d.rpc('whoami')).data.length, 0);
    assert.equal((await d.from('w3_nurses').select('*')).data.length, 0);
  }
  // 正規のログインは、更新後も使い続けられる
  assert.equal((await c.auth.refreshSession()).error, null);
  assert.equal((await c.rpc('whoami')).data.length, 1);
});

test('勝手に登録した利用者は何も見えない', async () => {
  const s = await anon.auth.signUp({ email: 'hcu-admin@kinmu.invalid', password: 'nottori-9999' });
  if (s.data.session) {
    const c = as(s.data.session.access_token);
    for (const k of ['nurses', 'requests', 'settings']) assert.equal((await c.from(`hcu_${k}`).select('*')).data.length, 0);
    assert.equal((await c.rpc('whoami')).data.length, 0);
  }
  await createClient(URL_, ANON, opts).auth.signInWithPassword({ email: 'hcu-admin@kinmu.invalid', password: 'nottori-9999' });
});

test('総当たり対策', async () => {
  sql('truncate private.login_attempts');
  const same = { 'cf-connecting-ip': '192.0.2.1' };
  for (let i = 0; i < 10; i++) assert.equal((await call({ action: 'login_admin', ward: 'f5', password: 'x' + i }, same)).status, 401);
  assert.equal((await call({ action: 'login_admin', ward: 'f5', password: PW }, same)).status, 429);
  assert.equal((await call({ action: 'login_admin', ward: 'f5', password: PW })).status, 200, '別の場所からは入れる');
  sql("insert into private.login_attempts(ward,role,ip) select 'f5','staff','s'||g from generate_series(1,99) g");
  // 並行で試しても上限を超えない
  const rs = await Promise.all(Array.from({ length: 8 }, () => call({ action: 'login_staff', ward: 'f5', code: '00000000' })));
  assert.equal(rs.filter((r) => r.status === 401).length, 1);
  assert.equal(rs.filter((r) => r.status === 429).length, 7);
  sql('truncate private.login_attempts');
  // 自分の番号で成功しても回数は戻らず、同僚の番号を試し続けられない
  const own = (await as(adminTok.w3).rpc('issue_staff_codes', { p_ward: 'w3', p_nurse_ids: [2] })).data.codes[0].code;
  for (let i = 0; i < 19; i++) assert.equal((await call({ action: 'login_staff', ward: 'w3', code: '1000000' + (i % 10) }, same)).status, 401);
  assert.equal((await call({ action: 'login_staff', ward: 'w3', code: own }, same)).status, 200);
  assert.equal((await call({ action: 'login_staff', ward: 'w3', code: '10000099' }, same)).status, 401);
  assert.equal((await call({ action: 'login_staff', ward: 'w3', code: '10000098' }, same)).status, 429);
  sql('truncate private.login_attempts');
});

test('窓口: 不正な入力と許可外のサイト', async () => {
  for (const b of [{}, null, [], { action: 'login_staff', ward: 'hcu', code: '123' }, { action: 'login_admin', ward: 'x', password: 'a' }, { action: 'login_admin', ward: 'hcu', password: { a: 1 } }])
    assert.equal((await call(b)).status, 400);
  assert.equal((await call({ action: 'login_admin', ward: 'hcu', password: PW }, { Origin: 'https://evil.example' })).status, 403);
  const ok = await call({ action: 'login_admin', ward: 'hcu', password: PW }, { Origin: 'https://hcu-schedule-app.vercel.app' });
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('access-control-allow-origin'), 'https://hcu-schedule-app.vercel.app');
});

test('2台同時ログイン', async () => {
  const rs = await Promise.all([1, 2].map(() => call({ action: 'login_staff', ward: 'hcu', code: codes.hcu[3] })));
  rs.forEach((r) => assert.equal(r.status, 200));
});
