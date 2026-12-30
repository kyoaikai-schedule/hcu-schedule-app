// ログイン処理。全部署のアプリで同じファイルを使う。
// 番号・パスワードの照合はすべてサーバー側で行い、画面側では判定しない。
import { supabase } from './supabase';

export interface WardAccount { role: 'admin' | 'staff'; nurseId: number | null; mustChange: boolean }
export interface WardSession { ward: string; role: 'admin' | 'staff'; nurseId: number | null; logout: () => Promise<void> }

const MESSAGES: Record<string, string> = {
  locked: '間違いが続いたため、一時的にログインを止めています。15分ほど待ってから、もう一度お試しください。',
  weak_password: 'このパスワードは使えません。10文字以上で、今と違う、推測されにくいものにしてください。',
  forbidden: 'この操作はできません。もう一度ログインしてください。',
  network: '通信できませんでした。電波やネットワークを確認して、もう一度お試しください。',
  server: 'サーバーで問題が起きました。少し待ってから、もう一度お試しください。',
};
const fail = (code: string, invalidText?: string): never => {
  throw new Error(code === 'invalid' ? invalidText ?? MESSAGES.server : MESSAGES[code] ?? MESSAGES.server);
};

const login = async (body: Record<string, string>, invalidText: string) => {
  let res: Response;
  try {
    res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/ward-auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: import.meta.env.VITE_SUPABASE_ANON_KEY },
      body: JSON.stringify(body),
    });
  } catch { return fail('network'); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) return fail(res.status === 401 ? 'invalid' : json.error ?? 'server', invalidText);
  const { error } = await supabase.auth.setSession({ access_token: json.access_token, refresh_token: json.refresh_token });
  if (error) return fail('server');
};

export const loginAdmin = (ward: string, password: string) =>
  login({ action: 'login_admin', ward, password }, 'パスワードが正しくありません。');
export const loginStaff = (ward: string, code: string) =>
  login({ action: 'login_staff', ward, code }, '番号が正しくありません。再発行された場合は、新しい番号を入力してください。');

export const logout = async () => {
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) sessionStorage.removeItem('kinmu-auth');
};

/** いまのログインが、この部署で有効かをサーバーに確かめる。無効なら null */
export const whoami = async (ward: string): Promise<WardAccount | null> => {
  const { data: s } = await supabase.auth.getSession();
  if (!s.session) return null;
  const { data, error } = await supabase.rpc('whoami');
  if (error) {
    if (error.code?.startsWith('PGRST3') || error.code === '42501') return null;
    throw new Error(MESSAGES.network);
  }
  const row = (data as any[])?.[0];
  if (!row || row.ward !== ward) return null;
  return { role: row.role, nurseId: row.nurse_id == null ? null : Number(row.nurse_id), mustChange: row.must_change };
};

const rpc = async (name: string, args: Record<string, unknown>, invalidText?: string) => {
  const { data, error } = await supabase.rpc(name, args);
  if (error) return fail(error.code === '42501' || error.code?.startsWith('PGRST3') ? 'forbidden' : error.code ? 'server' : 'network');
  if ((data as any)?.error) return fail((data as any).error, invalidText);
  return data as any;
};

/** 変更に成功すると全端末がログアウトされるため、この端末だけ新しいパスワードで入り直す */
export const changePassword = async (ward: string, current: string, next: string) => {
  await rpc('change_admin_password', { p_ward: ward, p_current: current, p_next: next }, '今のパスワードが正しくありません。');
  await loginAdmin(ward, next);
};
export const issueCodes = async (ward: string, ids: number[]): Promise<{ nurse_id: number; code: string }[]> =>
  (await rpc('issue_staff_codes', { p_ward: ward, p_nurse_ids: ids })).codes;
export const revokeCode = (ward: string, id: number) => rpc('revoke_staff_code', { p_ward: ward, p_nurse_id: id });
export const fetchIssuedStaff = async (ward: string): Promise<number[]> =>
  ((await rpc('issued_staff', { p_ward: ward })) as any[]).map(Number);

/** 自動作成サーバーに送る、本人確認用のヘッダー */
export const solverHeaders = async (apiKey: string): Promise<Record<string, string>> => {
  const { data } = await supabase.auth.getSession();
  return {
    'Content-Type': 'application/json',
    ...(data.session ? { Authorization: `Bearer ${data.session.access_token}` } : {}),
    ...(apiKey ? { 'X-API-Key': apiKey } : {}),
  };
};
