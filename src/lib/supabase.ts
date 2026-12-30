import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  const missing = [
    !supabaseUrl && 'VITE_SUPABASE_URL',
    !supabaseAnonKey && 'VITE_SUPABASE_ANON_KEY',
  ].filter(Boolean).join(' / ');
  const message = `環境変数が設定されていません（${missing}）。管理者に連絡してください。`;

  // 白画面のまま原因不明にならないよう、画面にも表示してから throw する
  const root = document.getElementById('root');
  if (root) {
    const box = document.createElement('div');
    box.setAttribute('style', 'max-width:640px;margin:80px auto;padding:24px;border:2px solid #dc2626;border-radius:8px;font-family:sans-serif;color:#7f1d1d;background:#fef2f2;');
    box.textContent = `設定エラー: ${message}`;
    root.replaceChildren(box);
  }
  throw new Error(message);
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    // ブラウザ(タブ)を閉じるとログアウトされる。共用端末に残さないため。
    storage: window.sessionStorage,
    storageKey: 'kinmu-auth',
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
});
