// Client-side Persian digit, duration, and date formatting helpers

const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

export const JALALI_MONTHS = [
  'فروردین',
  'اردیبهشت',
  'خرداد',
  'تیر',
  'مرداد',
  'شهریور',
  'مهر',
  'آبان',
  'آذر',
  'دی',
  'بهمن',
  'اسفند',
];

export function toFa(value) {
  return String(value ?? '').replace(/\d/g, (d) => PERSIAN_DIGITS[Number(d)]);
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatHHMM(minutes, { persian = true, showEmptyDash = false } = {}) {
  const num = Math.round(Number(minutes) || 0);
  if (showEmptyDash && num <= 0) return '—';
  const safe = Math.max(0, num);
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  const str = `${pad2(h)}:${pad2(m)}`;
  return persian ? toFa(str) : str;
}

export function formatHoursText(minutes) {
  const safe = Math.max(0, Math.round(Number(minutes) || 0));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (h === 0 && m === 0) return '۰ دقیقه';
  if (m === 0) return `${toFa(h)} ساعت`;
  if (h === 0) return `${toFa(m)} دقیقه`;
  return `${toFa(h)} ساعت و ${toFa(m)} دقیقه`;
}

export function formatCurrency(amount) {
  const num = Math.round(Number(amount) || 0);
  return `${toFa(num.toLocaleString('en-US'))} تومان`;
}

export function formatHHMMFromInput(hhmm) {
  if (!hhmm) return '—';
  return toFa(hhmm);
}

export function parseHHMM(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatElapsedSeconds(totalSeconds) {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return toFa(`${pad2(h)}:${pad2(m)}:${pad2(s)}`);
}

export function formatJalaliDateDisplay(isoDate) {
  if (!isoDate) return '';
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const date = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    timeZone: 'Asia/Tehran',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
}

export function formatLiveClockTehran(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tehran',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return toFa(`${map.hour}:${map.minute}:${map.second}`);
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

export function toEnDigits(input) {
  let out = String(input ?? '');
  PERSIAN_DIGITS.forEach((pd, i) => {
    out = out.replaceAll(pd, String(i));
  });
  ARABIC_DIGITS.forEach((ad, i) => {
    out = out.replaceAll(ad, String(i));
  });
  return out;
}

function addDaysIsoClient(isoDate, deltaDays) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!match) return isoDate;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function normalizeTimeToken(token) {
  const cleaned = token.trim().replace('/', '.');
  // HH:MM or H:MM
  let m = /^(\d{1,2}):(\d{1,2})$/.exec(cleaned);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${pad2(h)}:${pad2(min)}`;
    }
    return null;
  }
  // Decimal hour like 8.5 -> 08:30
  m = /^(\d{1,2})\.(\d{1,2})$/.exec(cleaned);
  if (m) {
    const h = Number(m[1]);
    const frac = Number(`0.${m[2]}`);
    const min = Math.round(frac * 60);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${pad2(h)}:${pad2(min)}`;
    }
    return null;
  }
  // Integer hour like 8 or 14 (or 24 -> 00:00 handled by caller? keep 0..23)
  m = /^(\d{1,2})$/.exec(cleaned);
  if (m) {
    const h = Number(m[1]);
    if (h >= 0 && h <= 23) {
      return `${pad2(h)}:00`;
    }
    return null;
  }
  return null;
}

// Lightweight exact Jalali -> Gregorian converter for client-side natural date parsing
const JALALI_BREAKS = [
  -61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097,
  2192, 2262, 2324, 2394, 2456, 3178,
];
const _div = (a, b) => Math.trunc(a / b);
const _mod = (a, b) => a - _div(a, b) * b;

function _jalCal(jy) {
  const bl = JALALI_BREAKS.length;
  const gy = jy + 621;
  let leapJ = -14;
  let jp = JALALI_BREAKS[0];
  let jump = 0;
  for (let i = 1; i < bl; i += 1) {
    const jm = JALALI_BREAKS[i];
    jump = jm - jp;
    if (jy < jm) break;
    leapJ = leapJ + _div(jump, 33) * 8 + _div(_mod(jump, 33), 4);
    jp = jm;
  }
  let n = jy - jp;
  leapJ = leapJ + _div(n, 33) * 8 + _div(_mod(n, 33) + 3, 4);
  if (_mod(jump, 33) === 4 && jump - n === 4) leapJ += 1;
  const leapG = _div(gy, 4) - _div((_div(gy, 100) + 1) * 3, 4) - 150;
  return { gy, march: 20 + leapJ - leapG };
}

function _g2d(gy, gm, gd) {
  let d =
    _div((gy + _div(gm - 8, 6) + 100100) * 1461, 4) +
    _div(153 * _mod(gm + 9, 12) + 2, 5) +
    gd -
    34840408;
  return d - _div(_div(gy + 100100 + _div(gm - 8, 6), 100) * 3, 4) + 752;
}

function _d2g(jdn) {
  let j = 4 * jdn + 139361631;
  j = j + _div(_div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
  const i = _div(_mod(j, 1461), 4) * 5 + 308;
  const gd = _div(_mod(i, 153), 5) + 1;
  const gm = _mod(_div(i, 153), 12) + 1;
  const gy = _div(j, 1461) - 100100 + _div(8 - gm, 6);
  return { gy, gm, gd };
}

export function jalaliToIso(jy, jm, jd) {
  if (jy < 1300 || jy > 1550 || jm < 1 || jm > 12 || jd < 1 || jd > 31) return null;
  const r = _jalCal(jy);
  const jdn = _g2d(r.gy, 3, r.march) + (jm - 1) * 31 - _div(jm, 7) * (jm - 7) + jd - 1;
  const g = _d2g(jdn);
  return `${g.gy}-${pad2(g.gm)}-${pad2(g.gd)}`;
}

/**
 * Parses natural Persian/English time ranges such as:
 *   "از 8 تا 10"
 *   "8 تا 10"
 *   "۸:۳۰ تا ۱۴:۱۵ دورکاری"
 *   "دیروز از 9 تا 13:30"
 *   "5 دی از 8 تا 12"
 *   "1405/10/03 9 تا 14"
 *   "8-10" / "8:30 - 16" / "9 الی 14" / "8.5 تا 12"
 * Returns null if invalid, or { work_date, day_label, check_in, check_out, check_out_next_day, duration_minutes, note }.
 */
export function parseQuickEntryText(rawInput, defaultDateIso, contextMonth = null) {
  const original = String(rawInput || '').trim();
  if (!original) return null;

  let text = toEnDigits(original)
    .replace(/\u200c/g, ' ')
    .replace(/[–—→]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

  let workDate = defaultDateIso || '';
  let dayLabel = '';
  let hasDayKeyword = false;

  const ctxJy = contextMonth?.jy || 1405;
  const ctxJm = contextMonth?.jm || 10;

  // 1. Check numeric Jalali date like 1405/10/05 or 1405-10-5
  const fullJalaliMatch = /\b(1[34]\d{2})[/\-](\d{1,2})[/\-](\d{1,2})\b/.exec(text);
  if (fullJalaliMatch) {
    const jy = Number(fullJalaliMatch[1]);
    const jm = Number(fullJalaliMatch[2]);
    const jd = Number(fullJalaliMatch[3]);
    const iso = jalaliToIso(jy, jm, jd);
    if (iso && jm >= 1 && jm <= 12) {
      workDate = iso;
      dayLabel = `${toFa(jd)} ${JALALI_MONTHS[jm - 1]} ${toFa(jy)}`;
      hasDayKeyword = true;
      text = text.replace(fullJalaliMatch[0], ' ');
    }
  }

  // 2. Check Persian month-name date like "5 دی" or "۱۵ بهمن"
  if (!hasDayKeyword) {
    const monthNamesPattern = JALALI_MONTHS.join('|');
    const namedMatch = new RegExp(`(\\d{1,2})\\s*(?:ام|م)?\\s*(${monthNamesPattern})(?:\\s*(1[34]\\d{2}))?`).exec(text);
    if (namedMatch) {
      const jd = Number(namedMatch[1]);
      const mName = namedMatch[2];
      const jm = JALALI_MONTHS.indexOf(mName) + 1;
      const jy = namedMatch[3] ? Number(namedMatch[3]) : ctxJy;
      const iso = jalaliToIso(jy, jm, jd);
      if (iso) {
        workDate = iso;
        dayLabel = `${toFa(jd)} ${mName}`;
        hasDayKeyword = true;
        text = text.replace(namedMatch[0], ' ');
      }
    }
  }

  // 3. Check relative keywords (پریروز / دیروز / امروز)
  if (!hasDayKeyword) {
    if (text.includes('پریروز')) {
      workDate = addDaysIsoClient(defaultDateIso, -2);
      dayLabel = 'پریروز';
      hasDayKeyword = true;
      text = text.replace(/پریروز/g, ' ');
    } else if (text.includes('دیروز')) {
      workDate = addDaysIsoClient(defaultDateIso, -1);
      dayLabel = 'دیروز';
      hasDayKeyword = true;
      text = text.replace(/دیروز/g, ' ');
    } else if (text.includes('امروز')) {
      workDate = defaultDateIso;
      dayLabel = 'امروز';
      hasDayKeyword = true;
      text = text.replace(/امروز/g, ' ');
    }
  }

  // Match optional "روز N" or "ام" leftover carefully — keep range matching crisp
  text = text.replace(/\s+/g, ' ').trim();

  // Match optional "از" + time1 + ("تا" | "الی" | "-" | "to") + time2
  const timeToken = '(\\d{1,2}(?:[:./]\\d{1,2})?)';
  const rangeRegex = new RegExp(
    `(?:از\\s+|ساعت\\s+|از\\s+ساعت\\s+)?${timeToken}\\s*(?:تا|الی|لغایت|to|-)\\s*(?:ساعت\\s+)?${timeToken}`
  );
  const match = rangeRegex.exec(text);
  if (!match) return null;

  const checkIn = normalizeTimeToken(match[1]);
  const checkOut = normalizeTimeToken(match[2]);
  if (!checkIn || !checkOut || checkIn === checkOut) return null;

  const inMin = parseHHMM(checkIn);
  const outMin = parseHHMM(checkOut);
  const nextDay = outMin < inMin;
  const durationMinutes = nextDay ? outMin + 1440 - inMin : outMin - inMin;

  // Remaining text becomes optional note
  const note = text
    .replace(match[0], ' ')
    .replace(/^\s*[-،,:;|•()\[\]]+|\s*[-،,:;|•()\[\]]+$/g, '')
    .replace(/\s*\bساعت\b\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    work_date: workDate,
    day_label: hasDayKeyword ? dayLabel : '',
    check_in: checkIn,
    check_out: checkOut,
    check_out_next_day: nextDay,
    duration_minutes: durationMinutes,
    note,
  };
}

