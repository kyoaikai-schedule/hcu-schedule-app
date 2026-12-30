// データベースの読み書き。全部署のアプリで同じファイルを使う。
// 失敗したときは必ずエラーを投げる(黙って失敗すると、保存されていないことに気付けないため)。
import { supabase } from './supabase';
import { whoami } from './auth';

type Shifts = Record<number, (string | null)[]>;

// 1回に取得できるのは1000行まで。職員33名以上の月は超えるため、分けて全件を取る。
const PAGE = 1000;
const fetchAll = async (build: () => any): Promise<any[]> => {
  const out: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().order('id', { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
};
const check = async (q: PromiseLike<{ error: any }>) => {
  const { error } = await q;
  if (error) throw error;
};

// 続けて操作したとき、保存が操作した順に行われるようにする(追い越しで古い内容が残るのを防ぐ)
const makeQueue = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T,>(fn: () => Promise<T>): Promise<T> => {
    const p = tail.then(fn);
    tail = p.catch(() => undefined);
    return p;
  };
};
const scheduleOrder = makeQueue();
/** 休み希望の保存は、連続する日をまとめて1つの操作としてこれで囲む */
export const inOrder = makeQueue();

export const createDBFunctions = (prefix: string, role: 'admin' | 'staff') => {
  const t = (name: string) => `${prefix}_${name}`;

  const fetchNursesFromDB = async () => {
    const { data, error } = await supabase.from(t('nurses')).select('*').order('display_order', { ascending: true }).order('id', { ascending: true });
    if (error) throw error;
    // ログインが無効になると、エラーではなく「0件」が返る。職員0名の部署と区別する。
    if (!data?.length && !(await whoami(prefix))) throw new Error('ログインが無効になりました。もう一度ログインしてください。');
    return data || [];
  };
  const upsertNurseToDB = (nurse: any) => check(supabase.from(t('nurses')).upsert(nurse, { onConflict: 'id' }));
  const deleteNurseFromDB = (id: number) => check(supabase.from(t('nurses')).delete().eq('id', id));

  const fetchRequestsFromDB = (year: number, month: number) =>
    fetchAll(() => supabase.from(t('requests')).select('*').eq('year', year).eq('month', month));
  const upsertRequestToDB = (nurseId: number, year: number, month: number, day: number, shiftType: string) =>
    check(supabase.from(t('requests')).upsert({ nurse_id: nurseId, year, month, day, shift_type: shiftType }, { onConflict: 'nurse_id,year,month,day' }));
  const deleteRequestFromDB = (nurseId: number, year: number, month: number, day: number) =>
    check(supabase.from(t('requests')).delete().eq('nurse_id', nurseId).eq('year', year).eq('month', month).eq('day', day));
  const clearNurseRequestsInDB = (nurseId: number, year: number, month: number) =>
    check(supabase.from(t('requests')).delete().eq('nurse_id', nurseId).eq('year', year).eq('month', month));
  const clearMonthRequestsInDB = (year: number, month: number) =>
    check(supabase.from(t('requests')).delete().eq('year', year).eq('month', month));

  const fetchSchedulesFromDB = (year: number, month: number) =>
    fetchAll(() => supabase.from(t('schedules')).select('*').eq('year', year).eq('month', month));
  // サーバー側で1回の処理として入れ替える。途中で失敗しても、元の勤務表が残る。
  const saveSchedulesToDB = async (year: number, month: number, scheduleData: Shifts | Record<string, (string | null)[]>) => {
    const rows: { nurse_id: number; day: number; shift: string }[] = [];
    Object.entries(scheduleData).forEach(([nurseId, shifts]) => {
      (shifts as (string | null)[]).forEach((shift, i) => {
        if (shift) rows.push({ nurse_id: parseInt(nurseId), day: i + 1, shift });
      });
    });
    await scheduleOrder(() => check(supabase.rpc('save_month_schedule', { p_ward: prefix, p_year: year, p_month: month, p_rows: rows })));
  };
  const clearMonthScheduleInDB = (year: number, month: number) =>
    scheduleOrder(() => check(supabase.from(t('schedules')).delete().eq('year', year).eq('month', month)));
  const updateScheduleCellInDB = (nurseId: number, year: number, month: number, day: number, shift: string | null) =>
    scheduleOrder(() => check(shift
      ? supabase.from(t('schedules')).upsert({ nurse_id: nurseId, year, month, day, shift }, { onConflict: 'nurse_id,year,month,day' })
      : supabase.from(t('schedules')).delete().eq('nurse_id', nurseId).eq('year', year).eq('month', month).eq('day', day)));

  const fetchSettingFromDB = async (key: string): Promise<string | null> => {
    // 職員には、本人の分だけをサーバーが切り出して返す
    if (role === 'staff') {
      if (key === 'nightNgPairs') return null;
      if (key === 'nurseShiftPrefs' || key.startsWith('prevMonth-')) {
        const { data, error } = key === 'nurseShiftPrefs'
          ? await supabase.rpc('my_shift_prefs', { p_ward: prefix })
          : await supabase.rpc('my_prev_month', { p_ward: prefix, p_key: key });
        if (error) throw error;
        return data ? JSON.stringify(data) : null;
      }
    }
    const { data, error } = await supabase.from(t('settings')).select('value').eq('key', key).maybeSingle();
    if (error) throw error;
    return data?.value || null;
  };
  const saveSettingToDB = (key: string, value: string) =>
    check(supabase.from(t('settings')).upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' }));

  const insertAuditLog = async (log: { action: string; user_type?: string; user_name?: string; nurse_id?: number; nurse_name?: string; year?: number; month?: number; day?: number; old_value?: string; new_value?: string; details?: string }) => {
    try {
      await check(supabase.from(t('audit_log')).insert({ ...log, user_type: role === 'staff' ? 'staff' : log.user_type || 'admin' }));
    } catch (e: any) { console.error('変更履歴の記録に失敗:', e?.code ?? '', e?.message ?? ''); }
  };
  const fetchAuditLogs = async (limit: number = 100) => {
    const { data, error } = await supabase.from(t('audit_log')).select('*').order('created_at', { ascending: false }).limit(limit);
    if (error) throw error;
    return data || [];
  };
  const deleteAuditLogs = () => check(supabase.from(t('audit_log')).delete().gte('id', 0));

  /** 「DB診断」ボタン用。読み取りだけを行い、データは変更しない */
  const diagnoseDB = async (): Promise<string[]> => {
    const out: string[] = [];
    try {
      out.push((await whoami(prefix)) ? '✅ ログイン: 有効' : '❌ ログイン: 無効（ログインし直してください）');
    } catch { out.push('❌ ログイン: 通信できません'); }
    for (const [name, label] of [['nurses', '職員'], ['requests', '休み希望'], ['schedules', '勤務表'], ['settings', '設定']]) {
      const { error } = await supabase.from(t(name)).select('*').limit(1);
      out.push(error ? `❌ ${label}: 読み込めません（${error.code || '通信エラー'}）` : `✅ ${label}: 読み込めます`);
    }
    return out;
  };

  return {
    fetchNursesFromDB, upsertNurseToDB, deleteNurseFromDB,
    fetchRequestsFromDB, upsertRequestToDB, deleteRequestFromDB, clearNurseRequestsInDB, clearMonthRequestsInDB,
    fetchSchedulesFromDB, saveSchedulesToDB, clearMonthScheduleInDB, updateScheduleCellInDB,
    fetchSettingFromDB, saveSettingToDB,
    insertAuditLog, fetchAuditLogs, deleteAuditLogs, diagnoseDB,
  };
};
