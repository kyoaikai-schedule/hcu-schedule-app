// ログインの入口。全部署のアプリで同じファイルを使う。
// ログインが済むまで勤務表の画面を作らないので、データも一切読み込まれない。
// ログアウトすると画面ごと破棄され、読み込んだデータも消える。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AlertCircle, Calendar, CheckCircle, Lock, Users, X } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { changePassword, loginAdmin, loginStaff, logout as signOut, whoami, type WardAccount, type WardSession } from '../lib/auth';
import { clearNotices, dismissNotice, getNotices, hasUnsaved, notifyError, subscribeNotices } from '../lib/notify';

export const APP_VERSION = 'v4.0.0';
const IDLE_MINUTES = { admin: 30, staff: 15 };

const Card = ({ children, tone = 'teal' }: { children: ReactNode; tone?: 'teal' | 'emerald' }) => (
  <div className={`min-h-screen bg-gradient-to-br ${tone === 'teal' ? 'from-slate-50' : 'from-emerald-50'} via-teal-50 to-cyan-100 flex items-center justify-center p-4 sm:p-6`}>
    <div className="bg-white/80 backdrop-blur-sm rounded-3xl shadow-2xl p-6 sm:p-10 w-full max-w-md border border-white/50">
      {children}
      <p className="text-center text-xs text-gray-400 mt-6">{APP_VERSION}</p>
    </div>
  </div>
);
const ErrorBox = ({ text }: { text: string }) =>
  text ? <div role="alert" className="text-sm text-red-600 bg-red-50 p-3 rounded-lg">{text}</div> : null;
const inputClass = 'w-full px-4 py-3 border-2 border-gray-200 rounded-xl focus:border-indigo-500 focus:outline-none transition-colors';
const primary = 'w-full px-6 py-3 bg-gradient-to-r from-teal-600 to-cyan-600 text-white rounded-xl font-semibold shadow-lg hover:shadow-xl transition-all disabled:opacity-50 disabled:cursor-not-allowed';

export const PasswordChangeForm = ({ ward, onDone }: { ward: string; onDone: () => void }) => {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (next.length < 10) return setError('新しいパスワードは10文字以上にしてください。');
    if (next !== again) return setError('新しいパスワードが、2回とも同じではありません。');
    setBusy(true);
    try { await changePassword(ward, current, next); onDone(); }
    catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <label className="block text-sm font-medium text-gray-700">今のパスワード
        <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className={`mt-1 ${inputClass}`} />
      </label>
      <label className="block text-sm font-medium text-gray-700">新しいパスワード（10文字以上）
        <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className={`mt-1 ${inputClass}`} />
      </label>
      <label className="block text-sm font-medium text-gray-700">新しいパスワード（もう一度）
        <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} className={`mt-1 ${inputClass}`} />
      </label>
      <ErrorBox text={error} />
      <button type="submit" disabled={busy || !current || !next || !again} className={primary}>{busy ? '変更中...' : 'パスワードを変更'}</button>
    </form>
  );
};

export const NoticeBar = () => {
  const notices = useSyncExternalStore(subscribeNotices, getNotices);
  useEffect(() => {
    // 個別に処理されなかった失敗も、必ず画面に出す
    const h = (e: PromiseRejectionEvent) => {
      console.error('処理エラー:', e.reason?.code ?? '', e.reason?.message ?? '');
      notifyError('処理に失敗しました。画面を読み込み直して、内容を確認してください。');
    };
    window.addEventListener('unhandledrejection', h);
    return () => window.removeEventListener('unhandledrejection', h);
  }, []);
  if (!notices.length) return null;
  return (
    <div className="fixed bottom-4 inset-x-4 z-[100] flex flex-col items-center gap-2 pointer-events-none" aria-live="assertive">
      {notices.map((n) => (
        <div key={n.id} className={`pointer-events-auto w-full max-w-lg flex items-start gap-3 rounded-xl shadow-xl border-2 p-4 ${n.kind === 'error' ? 'bg-red-50 border-red-400 text-red-800' : 'bg-emerald-50 border-emerald-400 text-emerald-800'}`}>
          {n.kind === 'error' ? <AlertCircle size={20} className="shrink-0 mt-0.5" /> : <CheckCircle size={20} className="shrink-0 mt-0.5" />}
          <p className="text-sm font-medium flex-1">{n.text}</p>
          <button onClick={() => dismissNotice(n.id)} aria-label="閉じる" className="p-1 rounded hover:bg-black/5"><X size={18} /></button>
        </div>
      ))}
    </div>
  );
};

export const AuthGate = ({ ward, wardName, onBack, children }: {
  ward: string; wardName: string; onBack?: () => void; children: (session: WardSession) => ReactNode;
}) => {
  const [account, setAccount] = useState<WardAccount | null>(null);
  const [checking, setChecking] = useState(true);
  const [screen, setScreen] = useState<'select' | 'admin' | 'staff'>('select');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [warnIdle, setWarnIdle] = useState(false);
  const lastActive = useRef(Date.now());

  const refresh = useCallback(async () => {
    setChecking(true);
    setError('');
    try {
      lastActive.current = Date.now();
      setAccount(await whoami(ward));
    } catch (e: any) { setAccount(null); setError(e.message); }
    finally { setChecking(false); }
  }, [ward]);
  useEffect(() => { refresh(); }, [refresh]);

  const leave = useCallback(async (message = '') => {
    // 入力直後の設定の自動保存(0.5秒後)を待ってから終了する
    await new Promise((r) => setTimeout(r, 700));
    await signOut();
    clearNotices();
    setAccount(null);
    setWarnIdle(false);
    setSecret('');
    setScreen('select');
    setError(message);
  }, []);

  // 別の端末での再発行・パスワード変更などで、ログインが切れたとき
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') setAccount((a) => {
        if (a) setError('ログインが切れました。もう一度ログインしてください。');
        return null;
      });
    });
    return () => data.subscription.unsubscribe();
  }, []);

  // 操作がないまま時間が過ぎたら、自動でログアウトする
  const role = account?.role;
  useEffect(() => {
    if (!role) return;
    lastActive.current = Date.now();
    const touch = () => { lastActive.current = Date.now(); };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchmove'];
    events.forEach((ev) => window.addEventListener(ev, touch, { passive: true, capture: true }));
    const timer = setInterval(() => {
      const idle = (Date.now() - lastActive.current) / 60000;
      // 保存できていない変更があるときは、気付けるよう2倍まで待つ
      const limit = IDLE_MINUTES[role] * (hasUnsaved() ? 2 : 1);
      setWarnIdle(idle >= limit - 1);
      if (idle >= limit) { clearInterval(timer); leave('しばらく操作がなかったため、ログアウトしました。'); }
    }, 5000);
    return () => { clearInterval(timer); events.forEach((ev) => window.removeEventListener(ev, touch, { capture: true })); };
  }, [role, leave]);

  const go = (s: typeof screen) => { setScreen(s); setSecret(''); setError(''); };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await (screen === 'admin' ? loginAdmin(ward, secret) : loginStaff(ward, secret));
      setSecret('');
      await refresh();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };

  if (account && !account.mustChange) {
    return (
      <>
        {children({ ward, role: account.role, nurseId: account.nurseId, logout: () => leave() })}
        {warnIdle && (
          <div className="fixed inset-0 bg-black/50 z-[110] flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl p-6 w-full max-w-sm text-center">
              <p className="font-bold text-gray-800 mb-2">まもなくログアウトします</p>
              <p className="text-sm text-gray-600 mb-4">続けて使う場合は、ボタンを押してください。</p>
              <button onClick={() => { lastActive.current = Date.now(); setWarnIdle(false); }} className={primary}>続けて使う</button>
            </div>
          </div>
        )}
      </>
    );
  }

  if (checking && !busy) return <Card><p className="text-center text-gray-500 py-8">確認しています...</p></Card>;

  if (account?.mustChange) {
    return (
      <Card>
        <h1 className="text-xl font-bold text-gray-800 text-center mb-2">パスワードを変更してください</h1>
        <p className="text-sm text-gray-600 mb-6">最初の1回だけ、配布された仮のパスワードを、師長さんだけが知るものに変えます。変更すると、勤務表を使えるようになります。</p>
        <PasswordChangeForm ward={ward} onDone={refresh} />
        <button onClick={() => leave()} className="w-full mt-3 px-4 py-2 text-gray-500 hover:text-gray-700 text-sm">やめる</button>
      </Card>
    );
  }

  if (screen === 'select') {
    return (
      <Card>
        <div className="text-center mb-8">
          <div className="bg-gradient-to-br from-teal-500 to-cyan-600 p-5 rounded-2xl inline-block mb-5 shadow-lg"><Calendar className="text-white" size={56} /></div>
          <h1 className="text-2xl sm:text-3xl font-bold text-gray-800">{wardName}勤務表システム</h1>
        </div>
        <div className="space-y-4">
          <ErrorBox text={error} />
          <button onClick={() => go('staff')} className="w-full px-6 py-5 bg-gradient-to-r from-emerald-500 to-teal-500 text-white rounded-2xl font-semibold text-lg shadow-lg hover:shadow-xl transition-all flex items-center justify-center gap-3"><Users size={24} />職員用（休み希望入力）</button>
          <button onClick={() => go('admin')} className="w-full px-6 py-5 bg-gradient-to-r from-teal-600 to-cyan-600 text-white rounded-2xl font-semibold text-lg shadow-lg hover:shadow-xl transition-all flex items-center justify-center gap-3"><Lock size={24} />管理者ログイン</button>
        </div>
        {onBack && <button onClick={onBack} className="w-full mt-6 px-4 py-3 text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-xl transition-colors text-sm">← 共愛会勤務表管理ポータルに戻る</button>}
      </Card>
    );
  }

  const isAdmin = screen === 'admin';
  return (
    <Card tone={isAdmin ? 'teal' : 'emerald'}>
      <button onClick={() => go('select')} className="mb-6 text-gray-500 hover:text-gray-700">← 戻る</button>
      <div className="text-center mb-8">
        <div className={`bg-gradient-to-br ${isAdmin ? 'from-teal-500 to-cyan-600' : 'from-emerald-500 to-teal-500'} p-4 rounded-2xl inline-block mb-4 shadow-lg`}>
          {isAdmin ? <Lock className="text-white" size={40} /> : <Users className="text-white" size={40} />}
        </div>
        <h1 className="text-2xl font-bold text-gray-800">{isAdmin ? '管理者ログイン' : '休み希望入力'}</h1>
        <p className="text-sm text-gray-500 mt-1">{wardName}</p>
      </div>
      <form onSubmit={submit} className="space-y-4">
        {isAdmin ? (
          <label className="block text-sm font-medium text-gray-700">パスワード
            <input type="password" autoComplete="current-password" autoFocus value={secret} onChange={(e) => setSecret(e.target.value)} className={`mt-2 ${inputClass}`} />
          </label>
        ) : (
          <label className="block text-sm font-medium text-gray-700">自分の番号（8桁）
            <input type="text" inputMode="numeric" autoComplete="off" autoFocus value={secret} placeholder="00000000"
              onChange={(e) => setSecret(e.target.value.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[^0-9]/g, '').slice(0, 8))}
              className="mt-2 w-full px-2 py-4 border-2 border-gray-200 rounded-xl text-center text-3xl font-mono tracking-widest focus:border-emerald-500 focus:outline-none transition-colors" />
          </label>
        )}
        <ErrorBox text={error} />
        <button type="submit" disabled={busy || (isAdmin ? !secret : secret.length !== 8)} className={primary}>{busy ? '確認中...' : isAdmin ? 'ログイン' : '入力画面へ'}</button>
      </form>
      <p className="mt-6 text-xs text-gray-500 bg-gray-50 p-4 rounded-xl">
        {isAdmin ? 'パスワードが分からないときは、DX推進室に連絡してください。' : '番号が分からないときは、師長さんに再発行を頼んでください。'}
      </p>
    </Card>
  );
};
