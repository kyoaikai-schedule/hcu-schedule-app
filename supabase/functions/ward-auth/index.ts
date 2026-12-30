// 勤務表アプリのログイン窓口。
// 番号・パスワードの照合と回数制限はDB関数 auth_verify_login が行い、
// ここでは照合に通った人にだけ Supabase のログイン情報(セッション)を発行する。
import { createClient } from 'npm:@supabase/supabase-js@2.58.0';

const WARDS = ['hcu', 'emergency', 'w4', 'w3', 'e3', 'e4', 'f5', 'outpatient'];
const ORIGINS = new Set([
  ...['hcu', 'w4', 'w3', 'e3', 'e4', 'f5', 'outpatient'].map((w) => `https://${w}-schedule-app.vercel.app`),
  'http://localhost:5173',
  ...(Deno.env.get('ALLOWED_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
]);

const url = Deno.env.get('SUPABASE_URL')!;
const noStore = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, noStore);

// 送信元IP。cf-connecting-ip は Supabase の手前にある Cloudflare が付け、利用者は上書きできない。
// 無い環境では x-forwarded-for を使うが、利用者が偽装できる可能性がある。
// そのため、IPに頼らない「部署全体での失敗回数」の上限をDB側で併用している。
function clientIp(req: Request): string {
  return req.headers.get('cf-connecting-ip')
    ?? req.headers.get('x-forwarded-for')?.split(',')[0].trim()
    ?? 'unknown';
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') ?? '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
    ...(ORIGINS.has(origin) ? {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    } : {}),
  };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return reply(405, { error: 'bad_request' });
  if (origin && !ORIGINS.has(origin)) return reply(403, { error: 'forbidden' });

  try {
    const raw = await req.text();
    if (raw.length > 2000) return reply(400, { error: 'bad_request' });
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'bad_request' }); }

    const role = body?.action === 'login_admin' ? 'admin' : body?.action === 'login_staff' ? 'staff' : null;
    const secret = role === 'admin' ? body.password : body?.code;
    const ward = body?.ward;
    if (!role || typeof secret !== 'string' || typeof ward !== 'string' || !WARDS.includes(ward)
      || (role === 'staff' && !/^\d{8}$/.test(secret)) || secret.length === 0 || secret.length > 200) {
      return reply(400, { error: 'bad_request' });
    }

    const { data: v, error } = await admin.rpc('auth_verify_login', { p_ward: ward, p_role: role, p_secret: secret, p_ip: clientIp(req) });
    if (error) throw error;
    if (v.status === 'locked') return reply(429, { error: 'locked' });
    if (v.status !== 'ok') return reply(401, { error: 'invalid' });

    let userId: string | null = v.user_id;
    if (!userId) {
      // 推測できないメールアドレスにする(先回りして登録されるのを防ぐ)。メールは送られない。
      const created = await admin.auth.admin.createUser({ email: `${crypto.randomUUID()}@kinmu.invalid`, email_confirm: true });
      if (created.error) throw created.error;
      const attached = await admin.rpc('auth_attach_user', { p_account_id: v.account_id, p_user_id: created.data.user.id, p_ward: ward, p_role: role, p_secret: secret });
      if (attached.error || attached.data !== created.data.user.id) await admin.auth.admin.deleteUser(created.data.user.id);
      if (attached.error) throw attached.error;
      if (!attached.data) return reply(401, { error: 'invalid' });
      userId = attached.data as string;
    }

    const u = await admin.auth.admin.getUserById(userId);
    if (u.error || !u.data.user?.email) throw u.error ?? new Error('user has no email');
    // 同じ人が2台で同時にログインすると片方の引換券が無効になるため、1回だけやり直す
    let session = null, last: unknown = null;
    for (let i = 0; i < 2 && !session; i++) {
      const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: u.data.user.email });
      if (link.error) throw link.error;
      // service_role のクライアントをログイン状態にしないよう、別のクライアントで受け取る
      const anon = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, noStore);
      const s = await anon.auth.verifyOtp({ type: 'magiclink', token_hash: link.data.properties.hashed_token });
      session = s.data.session;
      last = s.error;
    }
    if (!session) throw last ?? new Error('no session');

    return reply(200, {
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      must_change: v.must_change,
      nurse_id: v.nurse_id,
    });
  } catch (e) {
    // 番号・パスワードは記録しない
    console.error('ward-auth error:', (e as { code?: string })?.code ?? '', (e as Error)?.message ?? 'unknown');
    return reply(500, { error: 'server' });
  }
});
