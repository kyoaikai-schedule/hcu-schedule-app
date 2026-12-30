// 職員の番号の発行・再発行・無効化。全部署のアプリで同じファイルを使う。
// 番号は発行した直後だけ表示できる(サーバーにも元の番号は残らない)。
import { useEffect, useState } from 'react';
import * as XLSX from 'xlsx-js-style';
import { X } from 'lucide-react';
import { fetchIssuedStaff, issueCodes, revokeCode } from '../lib/auth';

interface Staff { id: number; name: string; position: string }

export const StaffCodesModal = ({ ward, wardName, staff, onClose }: { ward: string; wardName: string; staff: Staff[]; onClose: () => void }) => {
  const [issued, setIssued] = useState<Set<number> | null>(null);
  const [codes, setCodes] = useState<Record<number, string>>({});
  const [saved, setSaved] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const reload = () => fetchIssuedStaff(ward).then((ids) => setIssued(new Set(ids))).catch((e) => setError(e.message));
  useEffect(() => { reload(); }, [ward]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e: any) { setError(e.message); }
    await reload();
    setBusy(false);
  };
  const issue = (ids: number[]) => run(async () => {
    for (let i = 0; i < ids.length; i += 100) {
      const res = await issueCodes(ward, ids.slice(i, i + 100));
      setCodes((p) => ({ ...p, ...Object.fromEntries(res.map((r) => [r.nurse_id, r.code])) }));
      setSaved(false);
    }
  });

  const missing = staff.filter((s) => issued && !issued.has(s.id));
  const shown = staff.filter((s) => codes[s.id]);
  const issueAll = () => {
    if (issued?.size && !confirm(`全員（${staff.length}名）の番号を新しくします。\n今までの番号は、すぐに使えなくなります。\nよろしいですか？`)) return;
    issue(staff.map((s) => s.id));
  };
  const reissue = (s: Staff) => {
    if (issued?.has(s.id) && !confirm(`${s.name}さんの番号を新しくします。\n今までの番号は、すぐに使えなくなります。\nよろしいですか？`)) return;
    issue([s.id]);
  };
  const revoke = (s: Staff) => {
    if (!confirm(`${s.name}さんの番号を使えなくします。\nよろしいですか？`)) return;
    run(async () => {
      await revokeCode(ward, s.id);
      setCodes((p) => { const n = { ...p }; delete n[s.id]; return n; });
    });
  };
  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(shown.map((s) => `${s.name}（${s.position}）: ${codes[s.id]}`).join('\n'));
      setSaved(true);
      alert('表示中の番号をコピーしました。');
    } catch { setError('コピーできませんでした。Excel保存を使ってください。'); }
  };
  const saveExcel = () => {
    const ws = XLSX.utils.json_to_sheet(shown.map((s) => ({ 氏名: s.name, 役職: s.position, 番号: codes[s.id] })));
    ws['!cols'] = [{ wch: 16 }, { wch: 8 }, { wch: 12 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '番号一覧');
    XLSX.writeFile(wb, `${wardName}_職員番号.xlsx`);
    setSaved(true);
  };
  const close = () => {
    if (!saved && !confirm('発行した番号は、この画面を閉じると二度と表示できません。\nコピーまたはExcel保存をしていません。閉じてよろしいですか？')) return;
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 overflow-y-auto">
      <div className="min-h-full flex items-center justify-center p-2 sm:p-4">
        <div className="bg-white rounded-2xl p-4 sm:p-6 w-full max-w-3xl my-4">
          <div className="flex justify-between items-center mb-4">
            <h3 className="text-xl font-bold">職員の番号</h3>
            <button onClick={close} aria-label="閉じる" className="p-2 hover:bg-gray-100 rounded-full"><X size={24} /></button>
          </div>
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 mb-4 text-sm text-blue-800">
            職員は、この番号で休み希望の画面に入ります。本人だけに伝えてください。
            <strong className="block mt-1">番号は発行した直後だけ表示されます。この画面を閉じると、再表示できません。</strong>
          </div>
          {error && <div role="alert" className="text-sm text-red-600 bg-red-50 p-3 rounded-lg mb-4">{error}</div>}
          <div className="flex flex-wrap gap-2 mb-4">
            {missing.length > 0 && missing.length < staff.length && (
              <button disabled={busy} onClick={() => issue(missing.map((s) => s.id))} className="px-4 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded-lg disabled:opacity-50">未発行の{missing.length}名に発行</button>
            )}
            <button disabled={busy || !issued || !staff.length} onClick={issueAll} className="px-4 py-2 bg-teal-100 hover:bg-teal-200 text-teal-800 rounded-lg disabled:opacity-50">{busy ? '処理中...' : '全員分を発行'}</button>
            {shown.length > 0 && <>
              <button onClick={copyAll} className="px-4 py-2 bg-gray-100 hover:bg-gray-200 rounded-lg">表示中をコピー</button>
              <button onClick={saveExcel} className="px-4 py-2 bg-emerald-100 hover:bg-emerald-200 text-emerald-800 rounded-lg">Excel保存</button>
            </>}
          </div>
          <div className="space-y-2 max-h-[55vh] overflow-y-auto">
            {staff.length === 0 && <p className="text-center text-gray-500 py-6">先に「職員管理」から職員を登録してください。</p>}
            {staff.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-gray-50 rounded-xl">
                <div><span className="font-medium">{s.name}</span><span className="text-xs text-gray-500 ml-2">{s.position}</span></div>
                <div className="flex items-center gap-2">
                  {codes[s.id]
                    ? <span className="font-mono font-bold text-xl px-3 py-1 bg-white border-2 rounded-lg">{codes[s.id]}</span>
                    : <span className={`text-sm ${issued?.has(s.id) ? 'text-emerald-700' : 'text-gray-400'}`}>{!issued ? '確認中' : issued.has(s.id) ? '発行済み' : '未発行'}</span>}
                  <button disabled={busy || !issued} onClick={() => reissue(s)} className="px-3 py-2 bg-teal-100 hover:bg-teal-200 text-teal-700 rounded-lg text-sm disabled:opacity-50">{issued?.has(s.id) ? '再発行' : '発行'}</button>
                  {issued?.has(s.id) && <button disabled={busy} onClick={() => revoke(s)} className="px-3 py-2 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg text-sm disabled:opacity-50">無効にする</button>}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
