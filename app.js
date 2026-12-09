'use strict';
/*
 * ShiftPay — особистий трекер змін, обідів, понаднормових і зарплати.
 * Offline-first: усе зберігається в localStorage, синхронізація з Google Таблицею
 * через Google Apps Script (див. Code.gs).
 *
 * Час зберігається в ХВИЛИНАХ (цілі числа), години рахуються лише для показу —
 * так не накопичуються похибки float.
 */

const APP_VERSION = '1.1.1';
const STORAGE_KEY = 'shiftpay.v1';

const MONTHS = ['Січень', 'Лютий', 'Березень', 'Квітень', 'Травень', 'Червень',
  'Липень', 'Серпень', 'Вересень', 'Жовтень', 'Листопад', 'Грудень'];
const MONTHS_GEN = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];
const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];
const WEEKDAYS_LONG = ['неділя', 'понеділок', 'вівторок', 'середа', 'четвер', "п'ятниця", 'субота'];
const STATUS = { completed: 'Відпрацьована', planned: 'Запланована', day_off: 'Вихідний', sick: 'Лікарняний' };
const FORGOTTEN_HOURS = 16;

/* ====================================================================
 *  УТИЛІТИ
 * ==================================================================== */
const pad = (n) => String(n).padStart(2, '0');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const nowISO = () => new Date().toISOString();
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

function num(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? '').replace(',', '.').replace(/\s/g, ''));
  return isFinite(n) ? n : 0;
}
function dateStr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function todayStr() { return dateStr(new Date()); }
function parseDate(s) { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); }
function addDays(s, n) { const d = parseDate(s); d.setDate(d.getDate() + n); return dateStr(d); }
function hhmm(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function toMin(t) {
  if (!t || !/^\d{1,2}:\d{2}$/.test(t)) return null;
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
/** Тривалість інтервалу HH:MM–HH:MM з урахуванням переходу через 00:00. */
function spanMin(a, b) {
  const s = toMin(a), e = toMin(b);
  if (s == null || e == null) return 0;
  let d = e - s;
  if (d < 0) d += 1440;
  return d;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtHM(min) {
  min = Math.round(min || 0);
  const sign = min < 0 ? '-' : '';
  min = Math.abs(min);
  const h = Math.floor(min / 60), m = min % 60;
  if (!h) return sign + m + ' хв';
  if (!m) return sign + h + ' год';
  return sign + h + ' год ' + m + ' хв';
}
function fmtDec(min) { return String(round2((min || 0) / 60)); }
function fmtShortH(min) { const h = round2((min || 0) / 60); return (Math.round(h * 10) / 10) + 'г'; }
function fmtClock(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return pad(Math.floor(t / 3600)) + ':' + pad(Math.floor((t % 3600) / 60)) + ':' + pad(t % 60);
}
function fmtClockShort(ms) {
  const t = Math.max(0, Math.floor(ms / 60000));
  return Math.floor(t / 60) + ':' + pad(t % 60);
}
function compactTime(t) {
  if (!t) return '';
  const [h, m] = t.split(':');
  return m === '00' ? String(+h) : (+h) + ':' + m;
}
function fmtDateHuman(s) {
  const d = parseDate(s);
  return d.getDate() + ' ' + MONTHS_GEN[d.getMonth()] + ', ' + WEEKDAYS_LONG[d.getDay()];
}
function fmtDateShort(s) { const d = parseDate(s); return pad(d.getDate()) + '.' + pad(d.getMonth() + 1); }
const _nf = (typeof Intl !== 'undefined') ? new Intl.NumberFormat('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : null;
function moneyNum(n) { return _nf ? _nf.format(round2(n || 0)) : round2(n || 0).toFixed(2); }
function money(n, cur) { return moneyNum(n) + ' ' + (cur ?? (typeof S !== 'undefined' ? S.settings.currency : 'грн')); }

/* ====================================================================
 *  ЧИСТІ ФУНКЦІЇ РОЗРАХУНКУ (тестуються окремо, без DOM)
 * ==================================================================== */

function breakDur(b) {
  if (b && b.start && b.end) return spanMin(b.start, b.end);
  return Math.max(0, Math.round(num(b && b.duration_min)));
}

/** Скільки хвилин зміни припадає на нічний період (без неоплачуваних перерв із заданим часом). */
function nightMinutes(start, total, breaks, nightStart, nightEnd) {
  const S0 = toMin(start);
  const NS = toMin(nightStart) ?? 1320, NE = toMin(nightEnd) ?? 360;
  if (S0 == null || total <= 0 || NS === NE) return 0;
  const work = new Uint8Array(total).fill(1);
  (breaks || []).forEach((b) => {
    if (b.paid || !b.start || !b.end) return;
    const off = (toMin(b.start) - S0 + 1440) % 1440;
    const d = spanMin(b.start, b.end);
    for (let i = 0; i < d; i++) { const k = off + i; if (k < total) work[k] = 0; }
  });
  let n = 0;
  for (let i = 0; i < total; i++) {
    if (!work[i]) continue;
    const t = (S0 + i) % 1440;
    const isNight = NS > NE ? (t >= NS || t < NE) : (t >= NS && t < NE);
    if (isNight) n++;
  }
  return n;
}

/**
 * Головний розрахунок зміни.
 * paid = total − неоплачувані перерви = regular + overtime
 * earnings = regular×rate + overtime×rate×mult + night×rate×night% + bonus
 */
function calcShift(s, st) {
  const res = { total: 0, unpaidBreak: 0, paidBreak: 0, worked: 0, regular: 0, overtime: 0, night: 0,
    regularPay: 0, overtimePay: 0, nightPay: 0, bonus: num(s.bonus), earnings: 0 };
  if (s.status === 'day_off' || s.status === 'sick') { res.earnings = round2(res.bonus); return res; }

  const total = spanMin(s.start_time, s.end_time);
  const breaks = Array.isArray(s.breaks) ? s.breaks : [];
  let unpaid = 0, paidB = 0;
  breaks.forEach((b) => { const d = breakDur(b); if (b.paid) paidB += d; else unpaid += d; });
  let worked = Math.max(0, total - unpaid);
  const r = Math.round(num(st && st.rounding_min));
  if (r > 0) worked = Math.round(worked / r) * r;

  let ot = 0;
  if (s.overtime_mode === 'full') ot = worked;
  else if (s.overtime_mode === 'manual') ot = Math.min(worked, Math.max(0, Math.round(num(s.overtime_manual_min))));
  else { const thr = Math.round(num(s.ot_threshold_h) * 60); if (thr > 0) ot = Math.max(0, worked - thr); }
  const regular = worked - ot;

  const nightPct = num(s.night_pct);
  let night = 0;
  if (nightPct > 0 && total > 0) {
    night = Math.min(worked, nightMinutes(s.start_time, total, breaks, st && st.night_start, st && st.night_end));
  }

  const rate = num(s.hourly_rate);
  const mult = (s.overtime_multiplier === '' || s.overtime_multiplier == null) ? num(st && st.overtime_multiplier) : num(s.overtime_multiplier);
  res.total = total; res.unpaidBreak = unpaid; res.paidBreak = paidB; res.worked = worked;
  res.regular = regular; res.overtime = ot; res.night = night;
  res.regularPay = regular / 60 * rate;
  res.overtimePay = ot / 60 * rate * mult;
  res.nightPay = night / 60 * rate * nightPct / 100;
  res.earnings = round2(res.regularPay + res.overtimePay + res.nightPay + res.bonus);
  return res;
}

/** Ставка на дату: остання зміна ставки з датою ≤ date, інакше базова. */
function rateFromHistory(history, base, date) {
  let rate = num(base), best = '';
  (history || []).forEach((h) => { if (h.from <= date && h.from >= best) { best = h.from; rate = num(h.rate); } });
  return rate;
}

/** Підсумок за список змін. */
function summarize(list, st) {
  const o = { regular: 0, overtime: 0, night: 0, regularPay: 0, overtimePay: 0, nightPay: 0, bonus: 0,
    gross: 0, taxes: [], taxTotal: 0, net: 0, rates: new Set(), mults: new Set(), count: 0 };
  list.forEach((s) => {
    const rate = num(s.hourly_rate), mult = num(s.overtime_multiplier);
    o.regular += s.regular_minutes || 0;
    o.overtime += s.overtime_minutes || 0;
    o.night += s.night_minutes || 0;
    o.regularPay += (s.regular_minutes || 0) / 60 * rate;
    o.overtimePay += (s.overtime_minutes || 0) / 60 * rate * mult;
    o.nightPay += (s.night_minutes || 0) / 60 * rate * num(s.night_pct) / 100;
    o.bonus += num(s.bonus);
    if (s.regular_minutes || s.overtime_minutes) o.rates.add(rate);
    if (s.overtime_minutes) o.mults.add(mult);
    if (s.status === 'completed' || s.status === 'planned') o.count++;
  });
  o.regularPay = round2(o.regularPay); o.overtimePay = round2(o.overtimePay); o.nightPay = round2(o.nightPay);
  o.bonus = round2(o.bonus);
  o.gross = round2(o.regularPay + o.overtimePay + o.nightPay + o.bonus);
  if (st && st.tax_mode === 'gross') {
    o.taxes = (st.taxes || []).filter((t) => num(t.percent) > 0)
      .map((t) => ({ name: t.name || 'Податок', percent: num(t.percent), amount: round2(o.gross * num(t.percent) / 100) }));
    o.taxTotal = round2(o.taxes.reduce((a, t) => a + t.amount, 0));
  }
  o.net = round2(o.gross - o.taxTotal);
  return o;
}

/** Симулятор: довільні вхідні дані → розрахунок. */
function simulate(p) {
  const rate = num(p.rate), reg = num(p.reg), ot = num(p.ot), mult = num(p.mult), bonus = num(p.bonus), tax = num(p.tax);
  const regPay = round2(reg * rate), otPay = round2(ot * rate * mult);
  const gross = round2(regPay + otPay + bonus);
  const taxAmt = round2(gross * tax / 100);
  return { regPay, otPay, bonus: round2(bonus), gross, taxAmt, net: round2(gross - taxAmt) };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { spanMin, breakDur, nightMinutes, calcShift, rateFromHistory, summarize, simulate, fmtHM, fmtDec };
}

/* ====================================================================
 *  ДАЛІ — ЛИШЕ В БРАУЗЕРІ
 * ==================================================================== */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', boot);
}

/* ---------- Стан ---------- */
let S = null;
const ui = {
  tab: 'tracker',
  calY: new Date().getFullYear(), calM: new Date().getMonth(), fillTemplate: null,
  finY: new Date().getFullYear(), finM: new Date().getMonth(), finRange: 'month',
  customFrom: '', customTo: '',
  sim: null,
};
let F = null; // робоча копія зміни у формі
let syncing = false, syncTimer = null, lastSyncError = '';

function defaultSettings() {
  return {
    currency: 'грн',
    base_rate: 0,
    overtime_multiplier: 1.5,
    auto_ot_enabled: false,
    auto_ot_threshold_h: 8,
    rounding_min: 0,
    monthly_norm_h: 0,
    advance_day: 15,
    night_enabled: false, night_start: '22:00', night_end: '06:00', night_pct: 20,
    tax_mode: 'net',
    taxes: [{ name: 'ПДФО', percent: 18 }, { name: 'Військовий збір', percent: 5 }],
    rate_history: [],
    templates: [
      { id: 't1', name: 'День', status: 'planned', start: '09:00', end: '18:00', break_min: 60 },
      { id: 't2', name: 'Ніч', status: 'planned', start: '21:00', end: '06:00', break_min: 30 },
      { id: 't3', name: 'Довга', status: 'planned', start: '08:00', end: '20:00', break_min: 60 },
      { id: 't4', name: 'Вихідний', status: 'day_off', start: '', end: '', break_min: 0 },
    ],
    gas_url: '', gas_token: '',
    last_pull_ts: 0, last_sync_at: '',
  };
}
function emptyState() { return { version: 1, shifts: [], payments: [], settings: defaultSettings(), active: null, active_updated_at: '', active_pending: false }; }

function normalizeState(d) {
  const base = emptyState();
  if (!d || typeof d !== 'object') return base;
  const st = Object.assign(defaultSettings(), d.settings || {});
  if (!Array.isArray(st.taxes)) st.taxes = [];
  if (!Array.isArray(st.rate_history)) st.rate_history = [];
  if (!Array.isArray(st.templates)) st.templates = defaultSettings().templates;
  return {
    version: 1,
    shifts: Array.isArray(d.shifts) ? d.shifts.filter((x) => x && x.id) : [],
    payments: Array.isArray(d.payments) ? d.payments.filter((x) => x && x.id) : [],
    settings: st,
    active: d.active && d.active.start_ts ? d.active : null,
    active_updated_at: d.active_updated_at || '',
    active_pending: !!d.active_pending,
  };
}
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalizeState(JSON.parse(raw));
  } catch (e) { console.error(e); }
  return emptyState();
}
function persist() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(S)); }
  catch (e) { toast('Не вдалося зберегти локально: ' + e.message); }
  updateSyncPill();
}
/** Зберегти + запланувати синхронізацію (для змін у даних). */
function commit() { persist(); scheduleSync(); }

const rateForDate = (date) => rateFromHistory(S.settings.rate_history, S.settings.base_rate, date);
const liveShifts = () => S.shifts.filter((s) => !s.is_deleted);
const shiftsOn = (date) => liveShifts().filter((s) => s.date === date).sort((a, b) => (a.start_time || '').localeCompare(b.start_time || ''));

function newShift(date) {
  const st = S.settings;
  return {
    id: uid(), date,
    status: date > todayStr() ? 'planned' : 'completed',
    start_time: '09:00', end_time: '18:00',
    breaks: [],
    overtime_mode: 'auto', overtime_manual_min: 0,
    ot_threshold_h: st.auto_ot_enabled ? num(st.auto_ot_threshold_h) : 0,
    night_pct: st.night_enabled ? num(st.night_pct) : 0,
    hourly_rate: rateForDate(date), rate_override: false,
    overtime_multiplier: num(st.overtime_multiplier),
    bonus: 0, note: '',
    regular_minutes: 0, overtime_minutes: 0, night_minutes: 0, break_minutes: 0, total_earnings: 0,
    is_deleted: false, sync_status: 'pending', updated_at: nowISO(),
  };
}
function applyCalc(s) {
  const c = calcShift(s, S.settings);
  s.regular_minutes = c.regular;
  s.overtime_minutes = c.overtime;
  s.night_minutes = c.night;
  s.break_minutes = c.unpaidBreak;
  s.total_earnings = c.earnings;
  return c;
}
function touch(s) { s.updated_at = nowISO(); s.sync_status = 'pending'; }
function upsertShift(s) {
  applyCalc(s); touch(s);
  const i = S.shifts.findIndex((x) => x.id === s.id);
  if (i >= 0) S.shifts[i] = s; else S.shifts.push(s);
  commit();
}
function deleteShift(id, silent) {
  const s = S.shifts.find((x) => x.id === id);
  if (!s) return;
  s.is_deleted = true; touch(s); commit();
  if (!silent) {
    toast('Зміну видалено', 'Відмінити', () => {
      s.is_deleted = false; touch(s); commit(); renderCurrent();
    });
  }
}
/** Перерахунок ставок для змін від дати (крім змін із ручною ставкою). */
function recomputeRatesFrom(from) {
  let n = 0;
  S.shifts.forEach((s) => {
    if (s.is_deleted || s.rate_override || s.date < from) return;
    const r = rateForDate(s.date);
    if (num(s.hourly_rate) !== r) { s.hourly_rate = r; applyCalc(s); touch(s); n++; }
  });
  return n;
}
function countRateAffected(from, rate) {
  return liveShifts().filter((s) => !s.rate_override && s.date >= from && num(s.hourly_rate) !== num(rate)).length;
}

/* ---------- Активна зміна (таймер) ---------- */
function onBreak(a) { const b = a.breaks[a.breaks.length - 1]; return !!(b && b.start_ts && !b.end_ts); }
function activeBreakMs(a, now) {
  return a.breaks.reduce((acc, b) => {
    if (b.start_ts) return acc + ((b.end_ts || now) - b.start_ts);
    return acc + num(b.duration_min) * 60000;
  }, 0);
}
function activeStats(a, now) {
  const st = S.settings;
  const brMs = activeBreakMs(a, now);
  const paidMs = Math.max(0, now - a.start_ts - brMs);
  const paidMin = paidMs / 60000;
  const thr = st.auto_ot_enabled ? num(st.auto_ot_threshold_h) * 60 : 0;
  let ot = 0;
  if (a.ot_full) ot = paidMin; else if (thr > 0) ot = Math.max(0, paidMin - thr);
  const reg = paidMin - ot;
  const rate = rateForDate(dateStr(new Date(a.start_ts)));
  const mult = num(st.overtime_multiplier);
  const earn = reg / 60 * rate + ot / 60 * rate * mult;
  return { brMs, paidMs, otMs: ot * 60000, earn, thr, elapsedMs: now - a.start_ts };
}
function startShift() {
  S.active = { start_ts: Date.now(), breaks: [], ot_full: false };
  activeChanged(); renderTracker();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}
function toggleBreak() {
  const a = S.active; if (!a) return;
  const now = Date.now();
  if (onBreak(a)) a.breaks[a.breaks.length - 1].end_ts = now;
  else a.breaks.push({ start_ts: now, end_ts: null });
  activeChanged(); renderTracker();
}
function finishShift() {
  const a = S.active; if (!a) return;
  const now = Date.now();
  if (onBreak(a)) a.breaks[a.breaks.length - 1].end_ts = now;
  if (now - a.start_ts >= 24 * 3600000) {
    if (!confirm('Зміна триває понад 24 години. Схоже, ти забув її завершити. Зберегти все одно? (Потім можна виправити час у формі.)')) return;
  }
  const start = new Date(a.start_ts), end = new Date(now);
  const s = newShift(dateStr(start));
  s.status = 'completed';
  s.start_time = hhmm(start);
  s.end_time = hhmm(end);
  s.overtime_mode = a.ot_full ? 'full' : 'auto';
  s.breaks = a.breaks.map((b) => {
    if (b.start_ts) {
      const d = Math.round((b.end_ts - b.start_ts) / 60000);
      return { start: hhmm(new Date(b.start_ts)), end: hhmm(new Date(b.end_ts)), duration_min: d, paid: false };
    }
    return { start: '', end: '', duration_min: Math.round(num(b.duration_min)), paid: false };
  }).filter((b) => b.duration_min > 0);
  S.active = null;
  S.active_updated_at = nowISO(); S.active_pending = true;
  upsertShift(s);
  scheduleSync(600);
  renderTracker();
  toast('Зміну збережено: ' + fmtHM(s.regular_minutes + s.overtime_minutes), 'Редагувати', () => openShiftForm(s));
}

/* ====================================================================
 *  СИНХРОНІЗАЦІЯ З GOOGLE APPS SCRIPT
 * ==================================================================== */
function shiftToRow(s) {
  return {
    id: s.id, date: s.date, status: s.status, start_time: s.start_time || '', end_time: s.end_time || '',
    breaks: s.breaks || [], break_minutes: s.break_minutes || 0,
    regular_hours: round2((s.regular_minutes || 0) / 60),
    overtime_hours: round2((s.overtime_minutes || 0) / 60),
    night_hours: round2((s.night_minutes || 0) / 60),
    hourly_rate: num(s.hourly_rate), overtime_multiplier: num(s.overtime_multiplier),
    bonus: num(s.bonus), total_earnings: num(s.total_earnings), note: s.note || '',
    overtime_mode: s.overtime_mode || 'auto', overtime_manual_min: num(s.overtime_manual_min),
    ot_threshold_h: num(s.ot_threshold_h), night_pct: num(s.night_pct),
    rate_override: !!s.rate_override, is_deleted: !!s.is_deleted, updated_at: s.updated_at,
  };
}
const truthy = (v) => v === true || v === 'TRUE' || v === 'true' || v === 1;
function rowToShift(r) {
  let breaks = r.breaks;
  if (typeof breaks === 'string') { try { breaks = JSON.parse(breaks || '[]'); } catch (e) { breaks = []; } }
  return {
    id: String(r.id), date: String(r.date || ''), status: STATUS[r.status] ? r.status : 'completed',
    start_time: String(r.start_time || ''), end_time: String(r.end_time || ''),
    breaks: Array.isArray(breaks) ? breaks : [],
    overtime_mode: r.overtime_mode || 'auto', overtime_manual_min: num(r.overtime_manual_min),
    ot_threshold_h: num(r.ot_threshold_h), night_pct: num(r.night_pct),
    hourly_rate: num(r.hourly_rate), rate_override: truthy(r.rate_override),
    overtime_multiplier: num(r.overtime_multiplier), bonus: num(r.bonus), note: String(r.note || ''),
    regular_minutes: Math.round(num(r.regular_hours) * 60),
    overtime_minutes: Math.round(num(r.overtime_hours) * 60),
    night_minutes: Math.round(num(r.night_hours) * 60),
    break_minutes: num(r.break_minutes), total_earnings: num(r.total_earnings),
    is_deleted: truthy(r.is_deleted), sync_status: 'synced', updated_at: String(r.updated_at || ''),
  };
}
function payToRow(p) { return { id: p.id, date: p.date, amount: num(p.amount), note: p.note || '', is_deleted: !!p.is_deleted, updated_at: p.updated_at }; }
function rowToPay(r) {
  return { id: String(r.id), date: String(r.date || ''), amount: num(r.amount), note: String(r.note || ''),
    is_deleted: truthy(r.is_deleted), sync_status: 'synced', updated_at: String(r.updated_at || '') };
}
function mergeRemote(arr, remote) {
  const local = arr.find((x) => x.id === remote.id);
  if (!local) { arr.push(remote); return; }
  if (local.updated_at === remote.updated_at) return;
  if (local.sync_status === 'pending' && local.updated_at > remote.updated_at) return; // локальна новіша — відправиться наступного разу
  Object.assign(local, remote);
}
function pendingCount() {
  return S.shifts.filter((x) => x.sync_status === 'pending').length + S.payments.filter((x) => x.sync_status === 'pending').length;
}
/** Активна зміна змінилася: позначити для відправки на інші пристрої. */
function activeChanged() {
  S.active_updated_at = nowISO();
  S.active_pending = true;
  persist();
  scheduleSync(600);
}
function scheduleSync(delay) {
  clearTimeout(syncTimer);
  if (!S.settings.gas_url) return;
  syncTimer = setTimeout(() => syncNow(false), delay ?? 2500);
}
async function syncNow(manual) {
  const st = S.settings;
  if (!st.gas_url) { if (manual) { toast('Спершу вкажи URL Apps Script у налаштуваннях'); location.hash = '#settings'; } return; }
  if (!navigator.onLine) { if (manual) toast('Немає інтернету — дані збережено локально'); return; }
  if (syncing) return;
  syncing = true; updateSyncPill();

  const pendS = S.shifts.filter((x) => x.sync_status === 'pending');
  const pendP = S.payments.filter((x) => x.sync_status === 'pending');
  const sentActiveTs = S.active_pending ? S.active_updated_at : null;
  const sent = new Map();
  pendS.concat(pendP).forEach((x) => sent.set(x.id, x.updated_at));

  try {
    const res = await fetch(st.gas_url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // без preflight OPTIONS
      body: JSON.stringify({
        token: st.gas_token,
        push: { Shifts: pendS.map(shiftToRow), Payments: pendP.map(payToRow) },
        pull: true, since: st.last_pull_ts || 0,
        want_active: true,
        active_push: sentActiveTs ? { value: S.active, updated_at: sentActiveTs } : undefined,
      }),
      redirect: 'follow',
    });
    const text = await res.text();
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('сервер повернув не JSON (перевір URL і доступ «Anyone»)'); }
    if (!j.ok) throw new Error(j.error === 'unauthorized' ? 'невірний секретний ключ' : (j.error || 'помилка сервера'));

    const markSynced = (arr, info) => {
      if (!info) return;
      [].concat(info.accepted || [], info.rejected || []).forEach((id) => {
        const it = arr.find((x) => x.id === id);
        if (it && it.updated_at === sent.get(id)) it.sync_status = 'synced';
      });
    };
    markSynced(S.shifts, j.pushed && j.pushed.Shifts);
    markSynced(S.payments, j.pushed && j.pushed.Payments);

    const data = j.data || {}, conf = j.conflicts || {};
    [].concat(data.Shifts || [], conf.Shifts || []).forEach((r) => r && r.id && mergeRemote(S.shifts, rowToShift(r)));
    [].concat(data.Payments || [], conf.Payments || []).forEach((r) => r && r.id && mergeRemote(S.payments, rowToPay(r)));

    // активна зміна (живий таймер між пристроями)
    if (j.active) {
      if (j.active_accepted && S.active_updated_at === sentActiveTs) S.active_pending = false;
      const ra = j.active;
      if (ra.updated_at && ra.updated_at > (S.active_updated_at || '')) {
        S.active = ra.value && ra.value.start_ts ? ra.value : null;
        S.active_updated_at = ra.updated_at;
        S.active_pending = false;
      }
    }

    st.last_pull_ts = j.server_ts || st.last_pull_ts;
    st.last_sync_at = nowISO();
    lastSyncError = '';
    persist();
    if (manual) toast('Синхронізовано');
    if (ui.tab !== 'settings') renderCurrent(); // налаштування не перемальовуємо, щоб не зламати введення
  } catch (e) {
    lastSyncError = e.message || String(e);
    if (manual) toast('Помилка синхронізації: ' + lastSyncError);
  } finally {
    syncing = false;
    updateSyncPill();
    if (ui.tab === 'settings') { const el = document.getElementById('sync-info'); if (el) el.innerHTML = syncInfoHTML(); }
  }
}
function updateSyncPill() {
  const dot = document.getElementById('sync-dot'), txt = document.getElementById('sync-text');
  if (!dot) return;
  const pend = pendingCount();
  let cls = 'green', label = 'Синхронізовано';
  if (!navigator.onLine) { cls = 'grey'; label = pend ? 'Офлайн · ' + pend : 'Офлайн'; }
  else if (syncing) { cls = 'yellow pulse'; label = 'Синхронізація…'; }
  else if (!S.settings.gas_url) { cls = 'blue'; label = 'Лише локально'; }
  else if (lastSyncError) { cls = 'yellow'; label = 'Помилка · ' + pend; }
  else if (pend) { cls = 'yellow'; label = 'Не відправлено · ' + pend; }
  dot.className = 'dot ' + cls;
  txt.textContent = label;
  document.getElementById('sync-pill').title = lastSyncError ? 'Остання помилка: ' + lastSyncError : 'Натисни, щоб синхронізувати';
}

/* ====================================================================
 *  ІНТЕРФЕЙС: загальне
 * ==================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);

let toastTimer = null;
function toast(msg, actionLabel, actionFn) {
  const el = $('#toast'), btn = $('#toast-action');
  $('#toast-text').textContent = msg;
  if (actionLabel) { btn.hidden = false; btn.textContent = actionLabel; btn.onclick = () => { hideToast(); actionFn(); }; }
  else { btn.hidden = true; btn.onclick = null; }
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, actionLabel ? 6000 : 3200);
}
function hideToast() { const el = $('#toast'); el.classList.remove('show'); setTimeout(() => { el.hidden = true; }, 200); }

function openModal(html) {
  $('#sheet').innerHTML = html;
  $('#modal').hidden = false;
  document.body.classList.add('no-scroll');
}
function closeModal() {
  $('#modal').hidden = true;
  $('#sheet').innerHTML = '';
  document.body.classList.remove('no-scroll');
  F = null;
}

function setTab(tab) {
  if (!['tracker', 'calendar', 'finance', 'settings'].includes(tab)) tab = 'tracker';
  ui.tab = tab;
  document.querySelectorAll('.view').forEach((v) => { v.hidden = v.dataset.view !== tab; });
  document.querySelectorAll('[data-tab]').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  renderCurrent();
  window.scrollTo(0, 0);
}
function renderCurrent() {
  if (!S) return;
  ({ tracker: renderTracker, calendar: renderCalendar, finance: renderFinance, settings: renderSettings })[ui.tab]();
  updateSyncPill();
}

function shiftKind(s) {
  if (s.status === 'day_off') return 'off';
  if (s.status === 'sick') return 'sick';
  if (s.status === 'planned') return 'plan';
  return s.overtime_minutes > 0 ? 'ot' : 'work';
}
function shiftRowHTML(s, opts = {}) {
  const k = shiftKind(s);
  const time = (s.status === 'completed' || s.status === 'planned') ? `${s.start_time}–${s.end_time}` : STATUS[s.status];
  const paid = s.regular_minutes + s.overtime_minutes;
  return `
  <div class="shift-row k-${k}" data-action="edit-shift" data-id="${s.id}">
    <div class="sr-left">
      ${opts.showDate ? `<div class="sr-date">${fmtDateShort(s.date)} <small>${WEEKDAYS[(parseDate(s.date).getDay() + 6) % 7]}</small></div>` : ''}
      <div class="sr-main">
        <div class="sr-time">${esc(time)} ${s.status === 'planned' ? '<span class="tag plan">план</span>' : ''}${s.overtime_minutes ? '<span class="tag ot">OT</span>' : ''}${s.sync_status === 'pending' ? '<span class="tag pend" title="Не синхронізовано">●</span>' : ''}</div>
        <div class="sr-sub">${[paid ? fmtHM(paid) + (paid % 60 ? ' · ' + fmtDec(paid) + ' год' : '') + (s.overtime_minutes ? ' (OT ' + fmtHM(s.overtime_minutes) + ')' : '') : '', s.note ? esc(s.note) : ''].filter(Boolean).join(' · ')}</div>
      </div>
    </div>
    <div class="sr-right">
      <div class="sr-money">${moneyNum(s.total_earnings)}</div>
      ${opts.confirm && s.status === 'planned' && s.date <= todayStr() ? `<button class="btn small ok" data-action="confirm-planned" data-id="${s.id}">✓ Відпрацьовано</button>` : ''}
      ${opts.del ? `<button class="icon-btn danger" data-action="del-shift" data-id="${s.id}" title="Видалити">🗑</button>` : ''}
    </div>
  </div>`;
}

/* ====================================================================
 *  ЕКРАН: ТРЕКЕР
 * ==================================================================== */
function renderTracker() {
  const a = S.active, st = S.settings;
  const today = todayStr();
  const todays = shiftsOn(today);
  const rate = rateForDate(today);
  let timerHTML;
  if (a) {
    const brk = onBreak(a);
    const breaksList = a.breaks.map((b, i) => {
      const label = b.start_ts
        ? `${hhmm(new Date(b.start_ts))}–${b.end_ts ? hhmm(new Date(b.end_ts)) : '…'}`
        : 'Обід';
      const dur = b.start_ts ? (b.end_ts ? Math.round((b.end_ts - b.start_ts) / 60000) + ' хв' : 'триває') : num(b.duration_min) + ' хв';
      return `<span class="chip static">${label} · ${dur}${b.end_ts || !b.start_ts ? ` <button class="x" data-action="active-del-break" data-i="${i}" aria-label="Прибрати">✕</button>` : ''}</span>`;
    }).join('');
    timerHTML = `
      <div class="timer-status" id="t-status">${brk
        ? `🍽 На обіді з ${hhmm(new Date(a.breaks[a.breaks.length - 1].start_ts))} <span class="muted" style="font-weight:500">· зміна з ${hhmm(new Date(a.start_ts))}</span>`
        : `● Зміна триває · з ${hhmm(new Date(a.start_ts))}`}</div>
      ${brk ? `<div style="margin:10px auto 2px;padding:8px 14px;border-radius:12px;background:rgba(240,181,74,.14);color:var(--yellow);display:inline-flex;align-items:baseline;gap:10px">
        <span style="font-size:13px;font-weight:600">Обід триває</span>
        <b id="t-break-now" style="font-size:26px;font-variant-numeric:tabular-nums">00:00</b></div>` : ''}
      <div class="timer-big" id="t-paid" ${brk ? 'style="opacity:.55"' : ''}>00:00:00</div>
      <div class="timer-sub">${brk ? 'оплачуваний час (на паузі)' : 'оплачуваний час'}</div>
      <div class="timer-stats">
        <div><span>Обід</span><b id="t-break">0:00</b></div>
        <div><span>Заробіток</span><b id="t-earn">0</b></div>
        <div><span>Овертайм</span><b id="t-ot">—</b></div>
      </div>
      <div class="warn" id="t-forgot" hidden>Зміна триває вже понад ${FORGOTTEN_HOURS} год. Можливо, ти забув її завершити?</div>
      <div class="timer-actions">
        <button class="btn big ${brk ? 'ok' : 'warn-btn'}" data-action="toggle-break">${brk ? '↩ Повернувся з обіду' : '🍽 Пішов на обід'}</button>
        <button class="btn big danger" data-action="finish-shift">■ Завершити зміну</button>
      </div>
      <div class="quick">
        <span class="muted small">Обід без таймера:</span>
        ${[15, 30, 45, 60].map((m) => `<button class="chip" data-action="active-add-break" data-min="${m}">+${m} хв</button>`).join('')}
      </div>
      ${a.breaks.length ? `<div class="chips wrap">${breaksList}</div>` : ''}
      <label class="switch-row"><input type="checkbox" data-action="active-ot-full" ${a.ot_full ? 'checked' : ''}><span>Вся зміна понаднормова (вихідний день)</span></label>
      <details class="fix">
        <summary>Виправити час початку / скасувати</summary>
        <div class="row-inline">
          <input type="time" id="fix-start" value="${hhmm(new Date(a.start_ts))}">
          <button class="btn small" data-action="active-fix-start">Змінити початок</button>
          <button class="btn small danger ghost" data-action="active-cancel">Скасувати зміну</button>
        </div>
      </details>`;
  } else {
    timerHTML = `
      <div class="timer-status muted">Зміна не розпочата</div>
      <div class="timer-big muted">00:00:00</div>
      <div class="timer-sub">Ставка сьогодні: <b>${money(rate)}/год</b>${rate ? '' : ' — <a href="#settings">вкажи в налаштуваннях</a>'}</div>
      <div class="timer-actions"><button class="btn big primary" data-action="start-shift">▶ Почати зміну</button></div>`;
  }

  // міні-підсумок місяця
  const now = new Date();
  const from = dateStr(new Date(now.getFullYear(), now.getMonth(), 1));
  const to = dateStr(new Date(now.getFullYear(), now.getMonth() + 1, 0));
  const monthDone = liveShifts().filter((s) => s.date >= from && s.date <= to && s.status !== 'planned');
  const sm = summarize(monthDone, st);

  $('#view-tracker').innerHTML = `
    <section class="card timer-card ${a ? (onBreak(a) ? 'is-break' : 'is-run') : ''}">${timerHTML}</section>
    <section class="card">
      <div class="card-head"><h2>Сьогодні <small class="muted">${fmtDateHuman(today)}</small></h2>
        <button class="btn small" data-action="new-shift" data-date="${today}">+ Додати</button></div>
      ${todays.length ? todays.map((s) => shiftRowHTML(s, { confirm: true })).join('') : '<p class="muted empty">Записів на сьогодні немає. Запусти таймер або додай зміну вручну.</p>'}
    </section>
    <section class="card">
      <div class="card-head"><h2>${MONTHS[now.getMonth()]} — відпрацьовано</h2><a class="btn small ghost" href="#finance">Деталі →</a></div>
      <div class="kpis">
        <div class="kpi"><span>Години</span><b>${fmtDec(sm.regular + sm.overtime)}</b><small>${sm.overtime ? 'з них OT ' + fmtDec(sm.overtime) : 'без овертайму'}</small></div>
        <div class="kpi"><span>Зароблено</span><b>${moneyNum(sm.net)}</b><small>${st.tax_mode === 'gross' ? 'чистими' : st.currency}</small></div>
        <div class="kpi"><span>Змін</span><b>${sm.count}</b><small>${st.monthly_norm_h ? 'норма ' + st.monthly_norm_h + ' год' : ''}</small></div>
      </div>
    </section>`;
  tickTimer();
}
function tickTimer() {
  const a = S && S.active;
  if (!a || ui.tab !== 'tracker') return;
  const el = document.getElementById('t-paid');
  if (!el) return;
  const now = Date.now();
  const x = activeStats(a, now);
  el.textContent = fmtClock(x.paidMs);
  $('#t-break').textContent = fmtClockShort(x.brMs);
  const bn = document.getElementById('t-break-now');
  if (bn && onBreak(a)) {
    const ms = Math.max(0, now - a.breaks[a.breaks.length - 1].start_ts);
    bn.textContent = ms >= 3600000 ? fmtClock(ms) : pad(Math.floor(ms / 60000)) + ':' + pad(Math.floor(ms / 1000) % 60);
  }
  $('#t-earn').textContent = money(x.earn);
  const otEl = $('#t-ot');
  if (x.otMs > 0) { otEl.textContent = '+' + fmtClockShort(x.otMs); otEl.classList.add('ot-on'); el.classList.add('ot-on'); }
  else {
    otEl.textContent = x.thr > 0 && !a.ot_full ? 'через ' + fmtClockShort(x.thr * 60000 - x.paidMs) : '—';
    otEl.classList.remove('ot-on'); el.classList.remove('ot-on');
  }
  $('#t-forgot').hidden = x.elapsedMs < FORGOTTEN_HOURS * 3600000;
}

/* ====================================================================
 *  ФОРМА ЗМІНИ
 * ==================================================================== */
function openShiftForm(shift, date) {
  F = shift ? JSON.parse(JSON.stringify(shift)) : newShift(date || todayStr());
  F._isNew = !shift || !S.shifts.some((x) => x.id === shift.id && !x.is_deleted);
  if (!Array.isArray(F.breaks)) F.breaks = [];
  openModal(formHTML());
}
function rerenderForm() {
  const body = $('#sheet .sheet-body');
  const top = body ? body.scrollTop : 0;
  $('#sheet').innerHTML = formHTML();
  const nb = $('#sheet .sheet-body'); if (nb) nb.scrollTop = top;
}
function formHTML() {
  const f = F, st = S.settings;
  const timed = f.status === 'completed' || f.status === 'planned';
  const baseRate = rateForDate(f.date);
  const otH = Math.floor(num(f.overtime_manual_min) / 60), otM = Math.round(num(f.overtime_manual_min) % 60);
  const showNight = st.night_enabled || num(f.night_pct) > 0;
  const tpls = st.templates.filter((t) => t.status !== 'day_off' && t.start && t.end);
  const breaksHTML = f.breaks.length ? f.breaks.map((b, i) => `
      <div class="break-row">
        <span>${b.start && b.end ? `${b.start}–${b.end}` : 'Тривалістю'}</span>
        <b>${breakDur(b)} хв</b>
        <label class="mini"><input type="checkbox" data-bpaid="${i}" ${b.paid ? 'checked' : ''}> оплачувана</label>
        <button class="icon-btn" data-action="f-del-break" data-i="${i}" aria-label="Видалити перерву">✕</button>
      </div>`).join('') : '<p class="muted small">Перерв немає</p>';

  return `
  <div class="sheet-head">
    <h2>${f._isNew ? 'Нова зміна' : 'Редагування зміни'}</h2>
    <button class="icon-btn" data-action="close-modal" aria-label="Закрити">✕</button>
  </div>
  <div class="sheet-body">
    <div class="field"><label>Дата</label><input type="date" data-f="date" value="${f.date}"></div>
    <div class="seg four">${Object.entries(STATUS).map(([k, v]) => `<button data-action="f-status" data-v="${k}" class="${f.status === k ? 'on' : ''}">${v}</button>`).join('')}</div>

    ${timed ? `
    ${tpls.length ? `<div class="chips wrap">${tpls.map((t) => `<button class="chip" data-action="f-template" data-id="${t.id}">${esc(t.name)} ${compactTime(t.start)}–${compactTime(t.end)}</button>`).join('')}</div>` : ''}
    <div class="row2">
      <div class="field"><label>Початок</label><input type="time" data-f="start_time" value="${f.start_time}"></div>
      <div class="field"><label>Кінець</label><input type="time" data-f="end_time" value="${f.end_time}"></div>
    </div>

    <section class="block">
      <h3>Обід / перерви</h3>
      <div id="f-breaks">${breaksHTML}</div>
      <div class="sub-label">Інтервалом «з — до»</div>
      <div class="row-inline">
        <input type="time" id="f-bs" aria-label="Початок перерви">
        <span>–</span>
        <input type="time" id="f-be" aria-label="Кінець перерви">
        <button class="btn small" data-action="f-add-interval">Додати</button>
      </div>
      <div class="sub-label">Тривалістю</div>
      <div class="row-inline wrap">
        ${[15, 30, 45, 60].map((m) => `<button class="chip" data-action="f-add-break" data-min="${m}">+${m} хв</button>`).join('')}
        <input type="number" id="f-bm" min="1" step="1" placeholder="хв" class="w-num" inputmode="numeric">
        <button class="btn small" data-action="f-add-break-manual">Додати</button>
      </div>
    </section>

    <section class="block">
      <h3>Понаднормові</h3>
      <div class="seg three">
        <button data-action="f-otmode" data-v="auto" class="${f.overtime_mode === 'auto' ? 'on' : ''}">Авто-поріг</button>
        <button data-action="f-otmode" data-v="manual" class="${f.overtime_mode === 'manual' ? 'on' : ''}">Вручну</button>
        <button data-action="f-otmode" data-v="full" class="${f.overtime_mode === 'full' ? 'on' : ''}">Вся зміна</button>
      </div>
      ${f.overtime_mode === 'auto' ? `
        <div class="row-inline"><span class="muted small">Усе понад</span><input type="number" class="w-num" step="0.25" min="0" data-f="ot_threshold_h" value="${num(f.ot_threshold_h) || ''}" placeholder="0" inputmode="decimal"><span class="muted small">год — овертайм (0 — вимкнено)</span></div>` : ''}
      ${f.overtime_mode === 'manual' ? `
        <div class="row-inline"><span class="muted small">З них понаднормово:</span>
          <input type="number" class="w-num" min="0" step="1" data-f="ot_h" value="${otH || ''}" placeholder="0" inputmode="numeric"><span>год</span>
          <input type="number" class="w-num" min="0" max="59" step="1" data-f="ot_m" value="${otM || ''}" placeholder="0" inputmode="numeric"><span>хв</span></div>` : ''}
      ${f.overtime_mode === 'full' ? '<p class="muted small">100% оплачуваного часу піде в понаднормові (вихід у вихідний).</p>' : ''}
    </section>` : ''}

    <section class="block">
      <h3>Оплата</h3>
      ${timed ? `
      <div class="row2">
        <div class="field"><label>Ставка, ${esc(st.currency)}/год</label>
          <input type="number" step="0.01" min="0" data-f="hourly_rate" value="${num(f.hourly_rate)}" inputmode="decimal">
          <small class="hint" id="f-rate-hint">${f.rate_override ? `ручна · за датою ${moneyNum(baseRate)} <button class="link" data-action="f-rate-reset">скинути</button>` : 'за датою зміни'}</small>
        </div>
        <div class="field"><label>Коеф. овертайму</label>
          <input type="number" step="0.05" min="0" data-f="overtime_multiplier" value="${num(f.overtime_multiplier)}" inputmode="decimal">
          <div class="chips">${[1, 1.5, 2].map((v) => `<button class="chip ${num(f.overtime_multiplier) === v ? 'on' : ''}" data-action="f-mult" data-v="${v}">×${v.toFixed(1)}</button>`).join('')}</div>
        </div>
      </div>
      ${showNight ? `<div class="field"><label>Нічна доплата, % (${esc(st.night_start)}–${esc(st.night_end)})</label><input type="number" step="1" min="0" data-f="night_pct" value="${num(f.night_pct)}" inputmode="decimal"></div>` : ''}` : ''}
      <div class="field"><label>${f.status === 'sick' ? 'Нараховано за лікарняний' : 'Премія / доплата'}, ${esc(st.currency)}</label>
        <input type="number" step="0.01" data-f="bonus" value="${num(f.bonus) || ''}" placeholder="0" inputmode="decimal"></div>
    </section>

    <div class="field"><label>Нотатка</label><textarea data-f="note" rows="2" placeholder="Необов'язково">${esc(f.note)}</textarea></div>

    <div class="preview" id="f-preview">${formPreviewHTML()}</div>
  </div>
  <div class="sheet-foot">
    ${!f._isNew ? '<button class="btn danger ghost" data-action="f-delete">Видалити</button>' : '<span></span>'}
    <div class="foot-right">
      <button class="btn" data-action="close-modal">Скасувати</button>
      <button class="btn primary" data-action="f-save">Зберегти</button>
    </div>
  </div>`;
}
function formPreviewHTML() {
  const c = calcShift(F, S.settings);
  const cur = S.settings.currency;
  if (F.status === 'day_off' || F.status === 'sick') {
    return `<div class="pv-total"><span>Разом</span><b>${money(c.earnings, cur)}</b></div>`;
  }
  const rate = num(F.hourly_rate), mult = num(F.overtime_multiplier);
  return `
    <div class="pv-line"><span>Тривалість зміни</span><b>${fmtHM(c.total)}</b></div>
    <div class="pv-line"><span>Неоплачувані перерви</span><b>−${c.unpaidBreak} хв</b></div>
    <div class="pv-line strong"><span>Оплачувано</span><b>${fmtHM(c.worked)} · ${fmtDec(c.worked)} год</b></div>
    <div class="pv-line"><span>Основні: ${fmtDec(c.regular)} год × ${moneyNum(rate)}</span><b>${moneyNum(c.regularPay)}</b></div>
    <div class="pv-line ${c.overtime ? 'ot' : ''}"><span>Понаднормові: ${fmtDec(c.overtime)} год × ${moneyNum(rate)} × ${mult}</span><b>${moneyNum(c.overtimePay)}</b></div>
    ${num(F.night_pct) > 0 ? `<div class="pv-line"><span>Нічні: ${fmtDec(c.night)} год × ${num(F.night_pct)}%</span><b>${moneyNum(c.nightPay)}</b></div>` : ''}
    ${c.bonus ? `<div class="pv-line"><span>Премія</span><b>${moneyNum(c.bonus)}</b></div>` : ''}
    <div class="pv-total"><span>Разом за зміну</span><b>${money(c.earnings, cur)}</b></div>`;
}
function updatePreview() { const el = $('#f-preview'); if (el) el.innerHTML = formPreviewHTML(); }

function onFormInput(el) {
  if (!F) return;
  if (el.dataset.bpaid != null) {
    const b = F.breaks[+el.dataset.bpaid]; if (b) b.paid = el.checked;
    updatePreview(); return;
  }
  const k = el.dataset.f, v = el.value;
  if (k === 'ot_h' || k === 'ot_m') {
    const h = num($('[data-f="ot_h"]').value), m = num($('[data-f="ot_m"]').value);
    F.overtime_manual_min = Math.max(0, Math.round(h * 60 + m));
  } else if (k === 'hourly_rate') {
    F.hourly_rate = num(v);
    F.rate_override = Math.abs(F.hourly_rate - rateForDate(F.date)) > 1e-9;
    const hint = $('#f-rate-hint');
    if (hint) hint.innerHTML = F.rate_override ? `ручна · за датою ${moneyNum(rateForDate(F.date))} <button class="link" data-action="f-rate-reset">скинути</button>` : 'за датою зміни';
  } else if (k === 'date') {
    if (!v) return;
    F.date = v;
    if (!F.rate_override) { F.hourly_rate = rateForDate(v); const r = $('[data-f="hourly_rate"]'); if (r) r.value = F.hourly_rate; }
  } else if (['overtime_multiplier', 'bonus', 'night_pct', 'ot_threshold_h'].includes(k)) {
    F[k] = num(v);
    if (k === 'overtime_multiplier') document.querySelectorAll('[data-action="f-mult"]').forEach((b) => b.classList.toggle('on', num(b.dataset.v) === F[k]));
  } else {
    F[k] = v;
  }
  updatePreview();
}
function saveForm() {
  const f = F;
  if (!f.date) { toast('Вкажи дату'); return; }
  const timed = f.status === 'completed' || f.status === 'planned';
  if (timed && (toMin(f.start_time) == null || toMin(f.end_time) == null)) { toast('Вкажи час початку й кінця'); return; }
  if (timed && f.start_time === f.end_time) { toast('Початок і кінець збігаються'); return; }
  const s = JSON.parse(JSON.stringify(f));
  delete s._isNew;
  if (!timed) { s.start_time = ''; s.end_time = ''; s.breaks = []; }
  upsertShift(s);
  closeModal();
  renderCurrent();
  toast('Збережено');
}

/* ====================================================================
 *  ЕКРАН: КАЛЕНДАР
 * ==================================================================== */
function renderCalendar() {
  const y = ui.calY, m = ui.calM, st = S.settings;
  const first = new Date(y, m, 1);
  const offset = (first.getDay() + 6) % 7;
  const days = new Date(y, m + 1, 0).getDate();
  const today = todayStr();
  let cells = '';
  for (let i = 0; i < offset; i++) cells += '<div class="cal-cell empty"></div>';
  let planMin = 0, doneMin = 0, otMin = 0, planCount = 0, doneCount = 0;
  for (let d = 1; d <= days; d++) {
    const ds = y + '-' + pad(m + 1) + '-' + pad(d);
    const list = shiftsOn(ds);
    const s = list[0];
    list.forEach((x) => {
      const p = x.regular_minutes + x.overtime_minutes;
      if (x.status === 'planned') { planMin += p; planCount++; }
      if (x.status === 'completed') { doneMin += p; otMin += x.overtime_minutes; doneCount++; }
    });
    let inner = '';
    if (s) {
      const k = shiftKind(s);
      if (k === 'off') inner = '<span class="b-label">Вихідний</span>';
      else if (k === 'sick') inner = '<span class="b-label">Лікарн.</span>';
      else {
        inner = `<span class="b-time"><span class="compact">${compactTime(s.start_time)}–${compactTime(s.end_time)}</span><span class="full">${s.start_time}–${s.end_time}</span></span>
                 <span class="b-hours">${s.regular_minutes ? fmtShortH(s.regular_minutes) : ''}</span>${s.overtime_minutes ? '<span class="b-ot">+' + fmtShortH(s.overtime_minutes) + ' OT</span>' : ''}`;
      }
      if (list.length > 1) inner += `<span class="b-more">+${list.length - 1}</span>`;
    }
    const wd = (offset + d - 1) % 7;
    cells += `<button class="cal-cell ${s ? 'has k-' + shiftKind(s) : ''} ${ds === today ? 'today' : ''} ${wd >= 5 ? 'weekend' : ''}" data-action="cal-day" data-date="${ds}">
      <span class="c-num">${d}</span>${inner}</button>`;
  }
  const fill = ui.fillTemplate ? st.templates.find((t) => t.id === ui.fillTemplate) : null;

  $('#view-calendar').innerHTML = `
    <section class="card">
      <div class="month-nav">
        <button class="icon-btn" data-action="cal-prev" aria-label="Попередній місяць">‹</button>
        <h2>${MONTHS[m]} ${y}</h2>
        <button class="icon-btn" data-action="cal-next" aria-label="Наступний місяць">›</button>
        <button class="btn small ghost" data-action="cal-today">Сьогодні</button>
      </div>
      <div class="fill-bar">
        <span class="muted small">Заповнити шаблоном:</span>
        <div class="chips wrap">
          ${st.templates.map((t) => `<button class="chip ${ui.fillTemplate === t.id ? 'on' : ''}" data-action="cal-fill" data-id="${t.id}">${esc(t.name)}${t.start ? ' ' + compactTime(t.start) + '–' + compactTime(t.end) : ''}</button>`).join('')}
          ${ui.fillTemplate ? '<button class="chip danger" data-action="cal-fill" data-id="">✕ Готово</button>' : ''}
        </div>
      </div>
      ${fill ? `<div class="fill-hint">Торкайся днів, щоб поставити «${esc(fill.name)}». Повторний дотик прибирає запланований запис.</div>` : ''}
      <div class="cal-grid head">${WEEKDAYS.map((w, i) => `<div class="${i >= 5 ? 'weekend' : ''}">${w}</div>`).join('')}</div>
      <div class="cal-grid ${fill ? 'filling' : ''}">${cells}</div>
      <div class="legend">
        <span><i class="lg k-work"></i>Зміна</span><span><i class="lg k-ot"></i>З овертаймом</span>
        <span><i class="lg k-plan"></i>Запланована</span><span><i class="lg k-off"></i>Вихідний</span><span><i class="lg k-sick"></i>Лікарняний</span>
      </div>
    </section>
    <section class="card">
      <div class="kpis">
        <div class="kpi"><span>Відпрацьовано, год</span><b>${fmtDec(doneMin)}</b><small>${doneCount} змін${otMin ? ' · OT ' + fmtDec(otMin) : ''}</small></div>
        <div class="kpi"><span>Заплановано, год</span><b>${fmtDec(planMin)}</b><small>${planCount} змін</small></div>
        <div class="kpi"><span>Разом, год</span><b>${fmtDec(doneMin + planMin)}</b><small>${st.monthly_norm_h ? 'норма ' + st.monthly_norm_h : ''}</small></div>
      </div>
    </section>`;
}
function calFillDay(date) {
  const t = S.settings.templates.find((x) => x.id === ui.fillTemplate);
  if (!t) return;
  const list = shiftsOn(date);
  if (list.some((s) => s.status === 'completed')) { toast('У цей день уже є відпрацьована зміна'); return; }
  const same = list.find((s) => s.status === (t.status === 'day_off' ? 'day_off' : 'planned') && s.start_time === (t.start || '') && s.end_time === (t.end || '') && s._tpl === t.id);
  list.forEach((s) => deleteShift(s.id, true));
  if (same) { renderCalendar(); return; } // повторний дотик — прибрати
  const s = newShift(date);
  s._tpl = t.id;
  if (t.status === 'day_off') { s.status = 'day_off'; s.start_time = ''; s.end_time = ''; }
  else {
    s.status = date < todayStr() ? 'completed' : 'planned';
    s.start_time = t.start; s.end_time = t.end;
    if (num(t.break_min) > 0) s.breaks = [{ start: '', end: '', duration_min: Math.round(num(t.break_min)), paid: false }];
  }
  upsertShift(s);
  renderCalendar();
}
function openDay(date) {
  const list = shiftsOn(date);
  if (list.length === 0) { openShiftForm(null, date); return; }
  if (list.length === 1) { openShiftForm(list[0]); return; }
  openModal(`
    <div class="sheet-head"><h2>${fmtDateHuman(date)}</h2><button class="icon-btn" data-action="close-modal" aria-label="Закрити">✕</button></div>
    <div class="sheet-body">${list.map((s) => shiftRowHTML(s, { del: true })).join('')}</div>
    <div class="sheet-foot"><span></span><button class="btn primary" data-action="new-shift" data-date="${date}">+ Додати ще зміну</button></div>`);
}

/* ====================================================================
 *  ЕКРАН: ФІНАНСИ
 * ==================================================================== */
function periodRange() {
  const y = ui.finY, m = ui.finM;
  const last = new Date(y, m + 1, 0).getDate();
  const adv = Math.min(Math.max(1, Math.round(num(S.settings.advance_day)) || 15), last - 1);
  const d = (day) => y + '-' + pad(m + 1) + '-' + pad(day);
  switch (ui.finRange) {
    case 'adv': return { from: d(1), to: d(adv), label: `Аванс (1–${adv} ${MONTHS_GEN[m]})` };
    case 'main': return { from: d(adv + 1), to: d(last), label: `Основна (${adv + 1}–${last} ${MONTHS_GEN[m]})` };
    case 'custom': {
      const from = ui.customFrom || d(1), to = ui.customTo || d(last);
      return { from, to, label: `${fmtDateShort(from)}.${from.slice(0, 4)} – ${fmtDateShort(to)}.${to.slice(0, 4)}` };
    }
    default: return { from: d(1), to: d(last), label: `${MONTHS[m]} ${y}` };
  }
}
function renderFinance() {
  const st = S.settings, cur = st.currency;
  const { from, to, label } = periodRange();
  const inPeriod = liveShifts().filter((s) => s.date >= from && s.date <= to).sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time));
  const fact = summarize(inPeriod.filter((s) => s.status !== 'planned'), st);
  const fc = summarize(inPeriod, st);
  const payments = S.payments.filter((p) => !p.is_deleted && p.date >= from && p.date <= to).sort((a, b) => a.date.localeCompare(b.date));
  const received = round2(payments.reduce((a, p) => a + num(p.amount), 0));
  const diff = round2(fact.net - received);
  const rateTxt = fact.rates.size === 1 ? moneyNum([...fact.rates][0]) : (fact.rates.size ? 'різні ставки' : moneyNum(rateForDate(from)));
  const multTxt = fact.mults.size === 1 ? [...fact.mults][0] : (fact.mults.size ? 'різні' : st.overtime_multiplier);
  const norm = num(st.monthly_norm_h) * 60;
  const factMin = fact.regular + fact.overtime, fcMin = fc.regular + fc.overtime;
  const normBlock = (norm && ui.finRange === 'month') ? `
    <div class="norm">
      <div class="norm-head"><span>Місячна норма</span><b>${fmtDec(factMin)} / ${st.monthly_norm_h} год (${Math.round(factMin / norm * 100)}%)</b></div>
      <div class="bar"><i class="fc" style="width:${Math.min(100, fcMin / norm * 100)}%"></i><i class="fact" style="width:${Math.min(100, factMin / norm * 100)}%"></i></div>
      <small class="muted">З урахуванням запланованих: ${fmtDec(fcMin)} год${fcMin > norm ? ' · понад норму ' + fmtDec(fcMin - norm) + ' год' : ''}</small>
    </div>` : '';

  if (!ui.sim) ui.sim = { rate: rateForDate(todayStr()), reg: 160, ot: 0, mult: st.overtime_multiplier, bonus: 0, tax: st.tax_mode === 'gross' ? st.taxes.reduce((a, t) => a + num(t.percent), 0) : 0 };

  $('#view-finance').innerHTML = `
    <section class="card">
      <div class="month-nav">
        <button class="icon-btn" data-action="fin-prev" aria-label="Попередній місяць">‹</button>
        <h2>${MONTHS[ui.finM]} ${ui.finY}</h2>
        <button class="icon-btn" data-action="fin-next" aria-label="Наступний місяць">›</button>
      </div>
      <div class="seg four">
        ${[['month', 'Місяць'], ['adv', 'Аванс'], ['main', 'Основна'], ['custom', 'Період']].map(([k, v]) => `<button data-action="fin-range" data-v="${k}" class="${ui.finRange === k ? 'on' : ''}">${v}</button>`).join('')}
      </div>
      ${ui.finRange === 'custom' ? `<div class="row2"><div class="field"><label>З</label><input type="date" id="fin-from" value="${from}"></div><div class="field"><label>По</label><input type="date" id="fin-to" value="${to}"></div></div>` : ''}
    </section>

    <section class="card payslip">
      <div class="card-head"><h2>Розрахунок ЗП</h2><small class="muted">${esc(label)}</small></div>
      <div class="ps-line"><span>Основні години<br><small>${fmtDec(fact.regular)} год × ${rateTxt}</small></span><b>${moneyNum(fact.regularPay)}</b></div>
      <div class="ps-line ${fact.overtime ? 'ot' : ''}"><span>Понаднормові<br><small>${fmtDec(fact.overtime)} год × (${rateTxt} × ${multTxt})</small></span><b>${moneyNum(fact.overtimePay)}</b></div>
      ${fact.nightPay ? `<div class="ps-line"><span>Нічні доплати<br><small>${fmtDec(fact.night)} год</small></span><b>${moneyNum(fact.nightPay)}</b></div>` : ''}
      <div class="ps-line"><span>Премії / бонуси</span><b>${moneyNum(fact.bonus)}</b></div>
      ${st.tax_mode === 'gross' ? `<div class="ps-line sub"><span>Нараховано (брутто)</span><b>${moneyNum(fact.gross)}</b></div>` +
        fact.taxes.map((t) => `<div class="ps-line neg"><span>${esc(t.name)} ${t.percent}%</span><b>−${moneyNum(t.amount)}</b></div>`).join('') : ''}
      <div class="ps-total"><span>Разом до виплати</span><b>${money(fact.net, cur)}</b></div>
      <div class="ps-line forecast"><span>Прогноз із запланованими<br><small>${fmtDec(fcMin)} год, ${fc.count} змін</small></span><b>${money(fc.net, cur)}</b></div>
      ${normBlock}
    </section>

    <section class="card">
      <div class="card-head"><h2>Звірка з виплатами</h2><button class="btn small" data-action="pay-add">+ Виплата</button></div>
      ${payments.length ? payments.map((p) => `
        <div class="pay-row"><span>${fmtDateShort(p.date)}${p.note ? ' · ' + esc(p.note) : ''}${p.sync_status === 'pending' ? ' <span class="tag pend">●</span>' : ''}</span>
        <b>${moneyNum(p.amount)}</b><button class="icon-btn danger" data-action="pay-del" data-id="${p.id}" aria-label="Видалити">✕</button></div>`).join('')
        : '<p class="muted small">Запиши, скільки реально отримав, і застосунок покаже різницю з нарахованим.</p>'}
      <div class="ps-line"><span>Отримано</span><b>${moneyNum(received)}</b></div>
      <div class="ps-line ${Math.abs(diff) < 0.01 ? '' : diff > 0 ? 'neg' : 'pos'}"><span>${diff > 0.005 ? 'Ще мають доплатити' : diff < -0.005 ? 'Отримано більше на' : 'Різниці немає'}</span><b>${moneyNum(Math.abs(diff))}</b></div>
    </section>

    <section class="card">
      <div class="card-head"><h2>Зміни за період</h2>
        <div class="row-inline"><button class="btn small ghost" data-action="export-csv-period">⤓ CSV</button><button class="btn small" data-action="new-shift" data-date="${from <= todayStr() && todayStr() <= to ? todayStr() : from}">+ Додати</button></div></div>
      ${inPeriod.length ? inPeriod.map((s) => shiftRowHTML(s, { showDate: true, del: true })).join('') : '<p class="muted empty">У цьому періоді змін немає.</p>'}
    </section>

    <section class="card">
      <div class="card-head"><h2>Калькулятор ЗП</h2><small class="muted">нічого не зберігає</small></div>
      <div class="sim-grid">
        <div class="field"><label>Ставка/год</label><input type="number" step="0.01" data-sim="rate" value="${ui.sim.rate}" inputmode="decimal"></div>
        <div class="field"><label>Основні год</label><input type="number" step="0.25" data-sim="reg" value="${ui.sim.reg}" inputmode="decimal"></div>
        <div class="field"><label>Понаднормові год</label><input type="number" step="0.25" data-sim="ot" value="${ui.sim.ot}" inputmode="decimal"></div>
        <div class="field"><label>Коеф. OT</label><input type="number" step="0.05" data-sim="mult" value="${ui.sim.mult}" inputmode="decimal"></div>
        <div class="field"><label>Премія</label><input type="number" step="0.01" data-sim="bonus" value="${ui.sim.bonus}" inputmode="decimal"></div>
        <div class="field"><label>Податок, %</label><input type="number" step="0.1" data-sim="tax" value="${ui.sim.tax}" inputmode="decimal"></div>
      </div>
      <div id="sim-out">${simHTML()}</div>
    </section>`;
}
function simHTML() {
  const r = simulate(ui.sim);
  return `
    <div class="ps-line"><span>Основні</span><b>${moneyNum(r.regPay)}</b></div>
    <div class="ps-line"><span>Понаднормові</span><b>${moneyNum(r.otPay)}</b></div>
    <div class="ps-line"><span>Премія</span><b>${moneyNum(r.bonus)}</b></div>
    <div class="ps-line sub"><span>Брутто</span><b>${moneyNum(r.gross)}</b></div>
    <div class="ps-line neg"><span>Податок</span><b>−${moneyNum(r.taxAmt)}</b></div>
    <div class="ps-total"><span>На руки</span><b>${money(r.net)}</b></div>`;
}
function openPaymentForm() {
  openModal(`
    <div class="sheet-head"><h2>Отримана виплата</h2><button class="icon-btn" data-action="close-modal" aria-label="Закрити">✕</button></div>
    <div class="sheet-body">
      <div class="field"><label>Дата</label><input type="date" id="pay-date" value="${todayStr()}"></div>
      <div class="field"><label>Сума, ${esc(S.settings.currency)}</label><input type="number" step="0.01" id="pay-amount" inputmode="decimal" placeholder="0"></div>
      <div class="field"><label>Нотатка</label><input type="text" id="pay-note" placeholder="аванс, зарплата, премія…"></div>
    </div>
    <div class="sheet-foot"><span></span><div class="foot-right"><button class="btn" data-action="close-modal">Скасувати</button><button class="btn primary" data-action="pay-save">Зберегти</button></div></div>`);
}

/* ====================================================================
 *  ЕКРАН: НАЛАШТУВАННЯ
 * ==================================================================== */
function syncInfoHTML() {
  const st = S.settings;
  const pend = pendingCount();
  return `<small class="muted">${st.last_sync_at ? 'Остання синхронізація: ' + new Date(st.last_sync_at).toLocaleString('uk-UA') : 'Ще не синхронізовано'}
    · Невідправлених записів: ${pend}${lastSyncError ? `<br><span class="err">Помилка: ${esc(lastSyncError)}</span>` : ''}</small>`;
}
function renderSettings() {
  const st = S.settings;
  const hist = st.rate_history.slice().sort((a, b) => b.from.localeCompare(a.from));
  const taxSum = st.taxes.reduce((a, t) => a + num(t.percent), 0);
  $('#view-settings').innerHTML = `
    <section class="card">
      <h2>Ставка та овертайм</h2>
      <div class="row2">
        <div class="field"><label>Базова ставка за годину</label><input type="number" step="0.01" min="0" data-s="base_rate" value="${num(st.base_rate)}" inputmode="decimal">
          <small class="hint">Діє сьогодні: <b>${money(rateForDate(todayStr()))}</b>. Нові значення не змінюють уже записані зміни.</small></div>
        <div class="field"><label>Валюта</label><input type="text" data-s="currency" value="${esc(st.currency)}" maxlength="6"></div>
      </div>
      <div class="field"><label>Коефіцієнт понаднормових за замовчуванням</label>
        <div class="row-inline"><input type="number" step="0.05" min="0" class="w-num" data-s="overtime_multiplier" value="${num(st.overtime_multiplier)}" inputmode="decimal">
        ${[1, 1.5, 2].map((v) => `<button class="chip ${num(st.overtime_multiplier) === v ? 'on' : ''}" data-action="s-mult" data-v="${v}">×${v.toFixed(1)}</button>`).join('')}</div>
        <small class="hint">×1.0 — якщо OT платять як звичайні години, але хочеш бачити їх окремо.</small></div>
      <label class="switch-row"><input type="checkbox" data-s="auto_ot_enabled" ${st.auto_ot_enabled ? 'checked' : ''}><span>Авто-поріг овертайму</span></label>
      <div class="row-inline ${st.auto_ot_enabled ? '' : 'disabled'}"><span class="muted small">Усе понад</span><input type="number" step="0.25" min="0" class="w-num" data-s="auto_ot_threshold_h" value="${num(st.auto_ot_threshold_h)}" inputmode="decimal"><span class="muted small">год за зміну</span></div>
      <div class="row2">
        <div class="field"><label>Округлення оплачуваного часу</label>
          <select data-s="rounding_min">${[0, 5, 10, 15, 30].map((v) => `<option value="${v}" ${num(st.rounding_min) === v ? 'selected' : ''}>${v ? 'до ' + v + ' хв' : 'без округлення'}</option>`).join('')}</select></div>
        <div class="field"><label>Місячна норма, год</label><input type="number" step="1" min="0" data-s="monthly_norm_h" value="${num(st.monthly_norm_h) || ''}" placeholder="не задано" inputmode="decimal"></div>
      </div>
      <div class="field"><label>День, до якого включно рахується аванс</label><input type="number" step="1" min="1" max="28" class="w-num" data-s="advance_day" value="${num(st.advance_day)}" inputmode="numeric"></div>
    </section>

    <section class="card">
      <h2>Змінити ставку з дати</h2>
      <p class="muted small">Оновлює ставку в усіх змінах від вибраної дати (крім змін, де ставку виставлено вручну). Запис з історії можна видалити — зміни перерахуються назад.</p>
      <div class="row-inline wrap">
        <input type="date" id="rf-date" value="${todayStr()}">
        <input type="number" id="rf-rate" step="0.01" min="0" placeholder="Нова ставка" class="w-mid" inputmode="decimal">
        <button class="btn small primary" data-action="rate-from">Застосувати</button>
      </div>
      ${hist.length ? `<div class="list">${hist.map((h) => `<div class="pay-row"><span>з ${fmtDateShort(h.from)}.${h.from.slice(0, 4)}</span><b>${money(h.rate)}/год</b><button class="icon-btn danger" data-action="rate-del" data-from="${h.from}" aria-label="Видалити">✕</button></div>`).join('')}</div>` : ''}
    </section>

    <section class="card">
      <h2>Податки</h2>
      <div class="seg two">
        <button data-action="s-taxmode" data-v="net" class="${st.tax_mode === 'net' ? 'on' : ''}">Ставка вже чистими</button>
        <button data-action="s-taxmode" data-v="gross" class="${st.tax_mode === 'gross' ? 'on' : ''}">Брутто (вирахувати)</button>
      </div>
      ${st.tax_mode === 'gross' ? `
        ${st.taxes.map((t, i) => `<div class="row-inline"><input type="text" data-tax-name="${i}" value="${esc(t.name)}" class="w-mid"><input type="number" step="0.1" min="0" data-tax-pct="${i}" value="${num(t.percent)}" class="w-num" inputmode="decimal"><span>%</span><button class="icon-btn danger" data-action="tax-del" data-i="${i}" aria-label="Видалити">✕</button></div>`).join('')}
        <div class="row-inline"><button class="btn small" data-action="tax-add">+ Податок</button><span class="muted small">Разом: ${round2(taxSum)}%. Перевір ставки у свого бухгалтера.</span></div>` : ''}
    </section>

    <section class="card">
      <h2>Нічні години</h2>
      <label class="switch-row"><input type="checkbox" data-s="night_enabled" ${st.night_enabled ? 'checked' : ''}><span>Рахувати доплату за нічні години</span></label>
      <div class="row-inline wrap ${st.night_enabled ? '' : 'disabled'}">
        <span class="muted small">з</span><input type="time" data-s="night_start" value="${st.night_start}">
        <span class="muted small">до</span><input type="time" data-s="night_end" value="${st.night_end}">
        <span class="muted small">доплата</span><input type="number" step="1" min="0" class="w-num" data-s="night_pct" value="${num(st.night_pct)}" inputmode="decimal"><span>%</span>
      </div>
    </section>

    <section class="card">
      <h2>Шаблони змін</h2>
      ${st.templates.map((t, i) => `
        <div class="tpl-row">
          <input type="text" data-tpl="${i}" data-k="name" value="${esc(t.name)}" class="w-mid" aria-label="Назва">
          <select data-tpl="${i}" data-k="status"><option value="planned" ${t.status !== 'day_off' ? 'selected' : ''}>Зміна</option><option value="day_off" ${t.status === 'day_off' ? 'selected' : ''}>Вихідний</option></select>
          ${t.status !== 'day_off' ? `
          <input type="time" data-tpl="${i}" data-k="start" value="${t.start || ''}" aria-label="Початок">
          <input type="time" data-tpl="${i}" data-k="end" value="${t.end || ''}" aria-label="Кінець">
          <input type="number" data-tpl="${i}" data-k="break_min" value="${num(t.break_min)}" class="w-num" min="0" aria-label="Обід, хв"><span class="muted small">хв обід</span>` : ''}
          <button class="icon-btn danger" data-action="tpl-del" data-i="${i}" aria-label="Видалити">✕</button>
        </div>`).join('')}
      ${st.templates.length < 6 ? '<button class="btn small" data-action="tpl-add">+ Шаблон</button>' : ''}
    </section>

    <section class="card">
      <h2>Синхронізація з Google Таблицею</h2>
      <div class="field"><label>URL веб-додатку Apps Script</label><input type="url" data-s="gas_url" value="${esc(st.gas_url)}" placeholder="https://script.google.com/macros/s/…/exec"></div>
      <div class="field"><label>Секретний ключ (той самий, що в Code.gs)</label><input type="password" data-s="gas_token" value="${esc(st.gas_token)}" autocomplete="off"></div>
      <div class="row-inline"><button class="btn primary" data-action="sync-now">⟳ Синхронізувати зараз</button><button class="btn ghost small" data-action="sync-full">Завантажити все заново</button></div>
      <div id="sync-info">${syncInfoHTML()}</div>
    </section>

    <section class="card">
      <h2>Дані та резервні копії</h2>
      <p class="muted small">Дані живуть у пам'яті браузера. Регулярно роби резервну копію — особливо на iPhone.</p>
      <div class="row-inline wrap">
        <button class="btn" data-action="export-csv-all">⤓ CSV усіх змін</button>
        <button class="btn" data-action="backup">⤓ Резервна копія (JSON)</button>
        <button class="btn" data-action="restore">⤒ Відновити з копії</button>
      </div>
      <div class="row-inline"><button class="btn small danger ghost" data-action="wipe">Стерти всі локальні дані</button></div>
      <small class="muted">ShiftPay v${APP_VERSION}</small>
    </section>`;
}
function onSettingInput(el, isChange) {
  const st = S.settings, k = el.dataset.s;
  let v;
  if (el.type === 'checkbox') v = el.checked;
  else if (el.type === 'number' || k === 'rounding_min') v = num(el.value);
  else v = el.value.trim();
  if (k === 'gas_url' && v && !/^https:\/\//.test(v)) { if (isChange) toast('URL має починатися з https://'); return; }
  st[k] = v;
  if (k === 'gas_url' || k === 'gas_token') { st.last_pull_ts = 0; lastSyncError = ''; }
  persist();
  if (isChange && (el.type === 'checkbox' || k === 'currency' || k === 'base_rate' || k === 'overtime_multiplier')) renderSettings();
}

/* ---------- CSV / Бекап ---------- */
function csvCell(v) {
  const s = String(v ?? '');
  return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const dec = (n) => String(round2(n)).replace('.', ',');
function exportCSV(list, name) {
  const head = ['Дата', 'Статус', 'Початок', 'Кінець', 'Обід, хв', 'Основні год', 'Понаднормові год', 'Нічні год', 'Ставка', 'Коеф. OT', 'Премія', 'Сума', 'Нотатка'];
  const rows = list.slice().sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time)).map((s) => [
    s.date, STATUS[s.status] || s.status, s.start_time, s.end_time, s.break_minutes || 0,
    dec((s.regular_minutes || 0) / 60), dec((s.overtime_minutes || 0) / 60), dec((s.night_minutes || 0) / 60),
    dec(num(s.hourly_rate)), dec(num(s.overtime_multiplier)), dec(num(s.bonus)), dec(num(s.total_earnings)), s.note || '',
  ]);
  const sm = summarize(list.filter((s) => s.status !== 'planned'), S.settings);
  rows.push([]);
  rows.push(['Разом (без запланованих)', '', '', '', '', dec(sm.regular / 60), dec(sm.overtime / 60), dec(sm.night / 60), '', '', dec(sm.bonus), dec(sm.gross), '']);
  const csv = '﻿' + [head].concat(rows).map((r) => r.map(csvCell).join(';')).join('\r\n');
  download(name, csv, 'text/csv;charset=utf-8');
}
function download(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function backup() {
  const copy = JSON.parse(JSON.stringify(S));
  copy.settings.gas_token = ''; // секрет не кладемо у файл
  copy.exported_at = nowISO(); copy.app = 'ShiftPay'; copy.app_version = APP_VERSION;
  download('shiftpay-backup-' + todayStr() + '.json', JSON.stringify(copy, null, 2), 'application/json');
}
function restoreFromFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const d = JSON.parse(reader.result);
      if (!d || !Array.isArray(d.shifts)) throw new Error('це не резервна копія ShiftPay');
      if (d.import_mode === 'merge') { mergeImport(d); return; }
      if (!confirm(`Відновити ${d.shifts.length} змін із копії? Поточні локальні дані буде замінено.`)) return;
      const keep = { gas_url: S.settings.gas_url, gas_token: S.settings.gas_token };
      S = normalizeState(d);
      if (!S.settings.gas_url) S.settings.gas_url = keep.gas_url;
      if (!S.settings.gas_token) S.settings.gas_token = keep.gas_token;
      S.settings.last_pull_ts = 0;
      S.shifts.forEach((s) => { s.sync_status = 'pending'; });
      S.payments.forEach((p) => { p.sync_status = 'pending'; });
      commit(); renderCurrent(); toast('Дані відновлено');
    } catch (e) { toast('Помилка імпорту: ' + e.message); }
  };
  reader.readAsText(file);
}

/** Імпорт-доповнення (напр. перенесення з Supershift): додає зміни, не чіпаючи налаштування й активну зміну. */
function mergeImport(d) {
  const existing = new Set(S.shifts.map((x) => x.id));
  const fresh = d.shifts.filter((x) => x && x.id && x.date && !existing.has(x.id));
  if (!fresh.length) { toast('Усі зміни з цього файлу вже є в застосунку'); return; }
  const dates = fresh.map((x) => x.date).sort();
  if (!confirm(`Додати ${fresh.length} записів (${fmtDateShort(dates[0])}.${dates[0].slice(0, 4)} – ${fmtDateShort(dates[dates.length - 1])}.${dates[dates.length - 1].slice(0, 4)})?\nПоточні зміни й налаштування залишаться без змін.`)) return;
  fresh.forEach((x) => {
    const s = Object.assign(newShift(x.date), x);
    if (x.hourly_rate == null) { s.hourly_rate = rateForDate(x.date); s.rate_override = false; }
    if (x.overtime_multiplier == null) s.overtime_multiplier = num(S.settings.overtime_multiplier);
    if (!Array.isArray(s.breaks)) s.breaks = [];
    s.is_deleted = false;
    applyCalc(s); touch(s);
    S.shifts.push(s);
  });
  commit(); renderCurrent();
  toast(`Додано записів: ${fresh.length}`);
}

/* ====================================================================
 *  ОБРОБНИКИ ПОДІЙ
 * ==================================================================== */
const ACTIONS = {
  'close-modal': () => closeModal(),
  'sync-now': () => syncNow(true),
  'sync-full': () => { S.settings.last_pull_ts = 0; persist(); syncNow(true); },

  // трекер
  'start-shift': () => startShift(),
  'toggle-break': () => toggleBreak(),
  'finish-shift': () => finishShift(),
  'active-add-break': (el) => { S.active.breaks.push({ duration_min: num(el.dataset.min) }); activeChanged(); renderTracker(); },
  'active-del-break': (el) => { S.active.breaks.splice(+el.dataset.i, 1); activeChanged(); renderTracker(); },
  'active-ot-full': (el) => { S.active.ot_full = el.checked; activeChanged(); tickTimer(); },
  'active-fix-start': () => {
    const t = toMin($('#fix-start').value); if (t == null) return;
    const d = new Date(S.active.start_ts);
    d.setHours(Math.floor(t / 60), t % 60, 0, 0);
    if (d.getTime() > Date.now()) d.setDate(d.getDate() - 1);
    S.active.start_ts = d.getTime(); activeChanged(); renderTracker(); toast('Час початку змінено на ' + hhmm(d));
  },
  'active-cancel': () => { if (confirm('Скасувати активну зміну без збереження?')) { S.active = null; activeChanged(); renderTracker(); } },
  'confirm-planned': (el, e) => {
    e.stopPropagation();
    const s = S.shifts.find((x) => x.id === el.dataset.id); if (!s) return;
    s.status = 'completed'; upsertShift(s); renderCurrent(); toast('Позначено як відпрацьовану');
  },
  'new-shift': (el) => openShiftForm(null, el.dataset.date || todayStr()),
  'edit-shift': (el) => { const s = S.shifts.find((x) => x.id === el.dataset.id); if (s) openShiftForm(s); },
  'del-shift': (el, e) => {
    e.stopPropagation();
    deleteShift(el.dataset.id);
    if (!$('#modal').hidden) closeModal();
    renderCurrent();
  },

  // форма
  'f-status': (el) => {
    F.status = el.dataset.v;
    if ((F.status === 'completed' || F.status === 'planned') && !F.start_time) { F.start_time = '09:00'; F.end_time = '18:00'; }
    rerenderForm();
  },
  'f-template': (el) => {
    const t = S.settings.templates.find((x) => x.id === el.dataset.id); if (!t) return;
    F.start_time = t.start; F.end_time = t.end;
    F.breaks = num(t.break_min) > 0 ? [{ start: '', end: '', duration_min: Math.round(num(t.break_min)), paid: false }] : [];
    rerenderForm();
  },
  'f-add-interval': () => {
    const a = $('#f-bs').value, b = $('#f-be').value;
    if (!a || !b) { toast('Вкажи початок і кінець перерви'); return; }
    const d = spanMin(a, b);
    if (!d) { toast('Перерва має нульову тривалість'); return; }
    F.breaks.push({ start: a, end: b, duration_min: d, paid: false }); rerenderForm();
  },
  'f-add-break': (el) => { F.breaks.push({ start: '', end: '', duration_min: num(el.dataset.min), paid: false }); rerenderForm(); },
  'f-add-break-manual': () => {
    const m = Math.round(num($('#f-bm').value));
    if (m <= 0) { toast('Вкажи кількість хвилин'); return; }
    F.breaks.push({ start: '', end: '', duration_min: m, paid: false }); rerenderForm();
  },
  'f-del-break': (el) => { F.breaks.splice(+el.dataset.i, 1); rerenderForm(); },
  'f-otmode': (el) => {
    F.overtime_mode = el.dataset.v;
    if (F.overtime_mode === 'auto' && !num(F.ot_threshold_h) && S.settings.auto_ot_enabled) F.ot_threshold_h = num(S.settings.auto_ot_threshold_h);
    rerenderForm();
  },
  'f-mult': (el) => { F.overtime_multiplier = num(el.dataset.v); rerenderForm(); },
  'f-rate-reset': () => { F.rate_override = false; F.hourly_rate = rateForDate(F.date); rerenderForm(); },
  'f-save': () => saveForm(),
  'f-delete': () => { const id = F.id; closeModal(); deleteShift(id); renderCurrent(); },

  // календар
  'cal-prev': () => { ui.calM--; if (ui.calM < 0) { ui.calM = 11; ui.calY--; } renderCalendar(); },
  'cal-next': () => { ui.calM++; if (ui.calM > 11) { ui.calM = 0; ui.calY++; } renderCalendar(); },
  'cal-today': () => { const d = new Date(); ui.calY = d.getFullYear(); ui.calM = d.getMonth(); renderCalendar(); },
  'cal-fill': (el) => { ui.fillTemplate = el.dataset.id || null; renderCalendar(); },
  'cal-day': (el) => { if (ui.fillTemplate) calFillDay(el.dataset.date); else openDay(el.dataset.date); },

  // фінанси
  'fin-prev': () => { ui.finM--; if (ui.finM < 0) { ui.finM = 11; ui.finY--; } renderFinance(); },
  'fin-next': () => { ui.finM++; if (ui.finM > 11) { ui.finM = 0; ui.finY++; } renderFinance(); },
  'fin-range': (el) => { ui.finRange = el.dataset.v; renderFinance(); },
  'pay-add': () => openPaymentForm(),
  'pay-save': () => {
    const amount = num($('#pay-amount').value), date = $('#pay-date').value;
    if (!date || !amount) { toast('Вкажи дату й суму'); return; }
    S.payments.push({ id: uid(), date, amount: round2(amount), note: $('#pay-note').value.trim(), is_deleted: false, sync_status: 'pending', updated_at: nowISO() });
    commit(); closeModal(); renderFinance(); toast('Виплату додано');
  },
  'pay-del': (el) => {
    const p = S.payments.find((x) => x.id === el.dataset.id); if (!p) return;
    p.is_deleted = true; touch(p); commit(); renderCurrent();
    toast('Виплату видалено', 'Відмінити', () => { p.is_deleted = false; touch(p); commit(); renderCurrent(); });
  },
  'export-csv-period': () => {
    const { from, to } = periodRange();
    exportCSV(liveShifts().filter((s) => s.date >= from && s.date <= to), `shiftpay_${from}_${to}.csv`);
  },

  // налаштування
  's-mult': (el) => { S.settings.overtime_multiplier = num(el.dataset.v); persist(); renderSettings(); },
  's-taxmode': (el) => { S.settings.tax_mode = el.dataset.v; persist(); ui.sim = null; renderSettings(); },
  'tax-add': () => { S.settings.taxes.push({ name: 'Податок', percent: 0 }); persist(); renderSettings(); },
  'tax-del': (el) => { S.settings.taxes.splice(+el.dataset.i, 1); persist(); renderSettings(); },
  'tpl-add': () => { S.settings.templates.push({ id: uid(), name: 'Шаблон', status: 'planned', start: '09:00', end: '18:00', break_min: 60 }); persist(); renderSettings(); },
  'tpl-del': (el) => { S.settings.templates.splice(+el.dataset.i, 1); persist(); renderSettings(); },
  'rate-from': () => {
    const from = $('#rf-date').value, rate = round2(num($('#rf-rate').value));
    if (!from || rate <= 0) { toast('Вкажи дату й нову ставку'); return; }
    const hist = S.settings.rate_history.filter((h) => h.from !== from);
    hist.push({ from, rate });
    const n = countRateAffected(from, rate);
    if (!confirm(`Ставка ${money(rate)}/год з ${fmtDateShort(from)}.${from.slice(0, 4)}.\nБуде оновлено змін: ${n} (крім змін із ручною ставкою). Продовжити?`)) return;
    S.settings.rate_history = hist;
    if (!num(S.settings.base_rate)) S.settings.base_rate = rate;
    const changed = recomputeRatesFrom(from);
    commit(); renderSettings(); toast(`Ставку оновлено для ${changed} змін`);
  },
  'rate-del': (el) => {
    const from = el.dataset.from;
    if (!confirm('Видалити цю зміну ставки? Зміни від цієї дати буде перераховано за попередньою ставкою.')) return;
    S.settings.rate_history = S.settings.rate_history.filter((h) => h.from !== from);
    const changed = recomputeRatesFrom(from);
    commit(); renderSettings(); toast(`Перераховано змін: ${changed}`);
  },
  'export-csv-all': () => exportCSV(liveShifts(), `shiftpay_all_${todayStr()}.csv`),
  'backup': () => backup(),
  'restore': () => $('#import-file').click(),
  'wipe': () => {
    if (!confirm('Стерти ВСІ локальні дані (зміни, виплати, налаштування)? Дані в Google Таблиці залишаться.')) return;
    if (!confirm('Точно? Цю дію не можна скасувати.')) return;
    S = emptyState(); persist(); renderCurrent(); toast('Локальні дані стерто');
  },
};

function bindEvents() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const fn = ACTIONS[el.dataset.action];
    if (!fn) return;
    if (el.tagName === 'A') e.preventDefault();
    // чекбокси обробляємо по change
    if (el.tagName === 'INPUT' && el.type === 'checkbox') return;
    fn(el, e);
  });
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.matches('input[type=checkbox][data-action]')) { const fn = ACTIONS[el.dataset.action]; if (fn) fn(el, e); return; }
    if (el.dataset.s != null) { onSettingInput(el, true); return; }
    if (el.dataset.tpl != null) {
      const t = S.settings.templates[+el.dataset.tpl]; if (!t) return;
      const k = el.dataset.k;
      t[k] = k === 'break_min' ? Math.max(0, Math.round(num(el.value))) : el.value;
      persist(); if (k === 'status') renderSettings();
      return;
    }
    if (el.dataset.taxName != null) { S.settings.taxes[+el.dataset.taxName].name = el.value.trim(); persist(); return; }
    if (el.dataset.taxPct != null) { S.settings.taxes[+el.dataset.taxPct].percent = num(el.value); persist(); renderSettings(); return; }
    if (el.id === 'fin-from' || el.id === 'fin-to') {
      ui.customFrom = $('#fin-from').value; ui.customTo = $('#fin-to').value;
      if (ui.customFrom && ui.customTo && ui.customFrom > ui.customTo) { const t = ui.customFrom; ui.customFrom = ui.customTo; ui.customTo = t; }
      renderFinance(); return;
    }
    if (el.id === 'import-file' && el.files && el.files[0]) { restoreFromFile(el.files[0]); el.value = ''; return; }
    if (el.dataset.f != null || el.dataset.bpaid != null) onFormInput(el);
  });
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.f != null && el.type !== 'date') onFormInput(el);
    else if (el.dataset.sim != null) { ui.sim[el.dataset.sim] = num(el.value); const o = $('#sim-out'); if (o) o.innerHTML = simHTML(); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });

  window.addEventListener('hashchange', () => setTab(location.hash.slice(1)));
  window.addEventListener('online', () => { updateSyncPill(); syncNow(false); });
  window.addEventListener('offline', updateSyncPill);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { tickTimer(); if (pendingCount() || S.settings.gas_url) syncNow(false); }
  });
  // синхронізація між вкладками
  window.addEventListener('storage', (e) => { if (e.key === STORAGE_KEY) { S = loadState(); renderCurrent(); } });
}

/* ---------- Service Worker + оновлення ---------- */
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return;
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    const show = (w) => {
      const b = $('#update-banner'); b.hidden = false;
      $('#update-btn').onclick = () => { w.postMessage({ type: 'SKIP_WAITING' }); b.hidden = true; };
    };
    if (reg.waiting && navigator.serviceWorker.controller) show(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) show(nw); });
    });
    setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
  }).catch((e) => console.warn('SW:', e));
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (refreshing) return; refreshing = true; location.reload(); });
}

function boot() {
  S = loadState();
  // зміна, запущена ще до версії 1.1.0, — одразу поділитися нею з іншими пристроями
  if (S.active && !S.active_updated_at) { S.active_updated_at = nowISO(); S.active_pending = true; persist(); }
  bindEvents();
  setTab(location.hash.slice(1) || 'tracker');
  setInterval(tickTimer, 1000);
  // автооновлення: раз на хвилину, поки застосунок відкритий і видимий
  setInterval(() => {
    if (document.visibilityState === 'visible' && navigator.onLine && S.settings.gas_url && $('#modal').hidden) syncNow(false);
  }, 60000);
  registerSW();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if (S.settings.gas_url) setTimeout(() => syncNow(false), 800);
}
