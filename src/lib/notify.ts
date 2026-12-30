// 画面全体で共有する「お知らせ」。どの画面にいても、保存の失敗に気付けるようにする。
export interface Notice { id: number; kind: 'error' | 'info'; text: string }

let notices: Notice[] = [];
let seq = 0;
let unsaved = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());

export const subscribeNotices = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
export const getNotices = () => notices;
export const dismissNotice = (id: number) => { notices = notices.filter((n) => n.id !== id); emit(); };
export const clearNotices = () => { notices = []; unsaved = false; emit(); };

const add = (kind: Notice['kind'], text: string) => {
  if (notices.some((n) => n.text === text)) return;
  notices = [...notices.slice(-2), { id: ++seq, kind, text }];
  emit();
};
export const notifyError = (text: string) => add('error', text);
export const notifyInfo = (text: string) => add('info', text);

/** 保存できていない変更があるか(自動ログアウトを遅らせるために使う) */
export const setUnsaved = (v: boolean) => { unsaved = v; };
export const hasUnsaved = () => unsaved;

/** 保存失敗を画面に知らせる */
export const notifySaveError = (e: unknown) => {
  console.error('保存エラー:', (e as any)?.code ?? '', (e as any)?.message ?? e);
  setUnsaved(true);
  const code = (e as any)?.code;
  notifyError(code === '42501' || code === 'PGRST301' || code === 'PGRST303'
    ? '保存できませんでした。ログインの期限が切れたか、権限がありません。もう一度ログインしてください。'
    : '保存できませんでした。通信を確認し、もう一度操作してください。');
};
