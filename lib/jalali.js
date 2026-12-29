'use strict';

// Exact Tehran timezone & Jalali (Solar Hijri) calendar utilities.
// Uses standard Node Intl ('Asia/Tehran' + 'persian' calendar) so dates align
// accurately with Iran's official calendar and DST rules.

const TEHRAN_TZ = 'Asia/Tehran';

const JALALI_MONTHS = [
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

const WEEKDAYS_FA = {
  Sat: 'شنبه',
  Sun: 'یکشنبه',
  Mon: 'دوشنبه',
  Tue: 'سه‌شنبه',
  Wed: 'چهارشنبه',
  Thu: 'پنج‌شنبه',
  Fri: 'جمعه',
};

const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

function toFaDigits(input) {
  return String(input).replace(/\d/g, (d) => PERSIAN_DIGITS[Number(d)]);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getTehranNowParts(date = new Date()) {
  const isoParts = new Intl.DateTimeFormat('en-US', {
    timeZone: TEHRAN_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(date);

  const map = {};
  for (const p of isoParts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }

  const gy = Number(map.year);
  const gm = Number(map.month);
  const gd = Number(map.day);
  const hour = Number(map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);

  const jalali = gregorianToJalali(gy, gm, gd);
  return {
    gy,
    gm,
    gd,
    hour,
    minute,
    second,
    workDate: `${gy}-${pad2(gm)}-${pad2(gd)}`,
    timeHHMM: `${pad2(hour)}:${pad2(minute)}`,
    timeHHMMSS: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
    weekdayEn: map.weekday,
    weekdayFa: WEEKDAYS_FA[map.weekday] || map.weekday,
    jy: jalali.jy,
    jm: jalali.jm,
    jd: jalali.jd,
    jalaliDate: `${jalali.jy}-${pad2(jalali.jm)}-${pad2(jalali.jd)}`,
    jalaliMonthKey: `${jalali.jy}-${pad2(jalali.jm)}`,
  };
}

// Pure integer algorithm (Kazimierz M. Borkowski / jalaali-js) for fast, exact conversion
function div(a, b) {
  return Math.trunc(a / b);
}

function mod(a, b) {
  return a - div(a, b) * b;
}

const JALALI_BREAKS = [
  -61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097,
  2192, 2262, 2324, 2394, 2456, 3178,
];

function jalCal(jy) {
  const bl = JALALI_BREAKS.length;
  const gy = jy + 621;
  let leapJ = -14;
  let jp = JALALI_BREAKS[0];
  let jump = 0;

  if (jy < jp || jy >= JALALI_BREAKS[bl - 1]) {
    throw new Error(`Invalid Jalali year: ${jy}`);
  }

  for (let i = 1; i < bl; i += 1) {
    const jm = JALALI_BREAKS[i];
    jump = jm - jp;
    if (jy < jm) break;
    leapJ = leapJ + div(jump, 33) * 8 + div(mod(jump, 33), 4);
    jp = jm;
  }

  let n = jy - jp;
  leapJ = leapJ + div(n, 33) * 8 + div(mod(n, 33) + 3, 4);
  if (mod(jump, 33) === 4 && jump - n === 4) {
    leapJ += 1;
  }

  const leapG = div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150;
  const march = 20 + leapJ - leapG;

  if (jump - n < 6) {
    n = n - jump + div(jump + 4, 33) * 33;
  }
  let leap = mod(mod(n + 1, 33) - 1, 4);
  if (leap === -1) leap = 4;

  return { leap, gy, march };
}

function g2d(gy, gm, gd) {
  let d =
    div((gy + div(gm - 8, 6) + 100100) * 1461, 4) +
    div(153 * mod(gm + 9, 12) + 2, 5) +
    gd -
    34840408;
  d = d - div(div(gy + 100100 + div(gm - 8, 6), 100) * 3, 4) + 752;
  return d;
}

function d2g(jdn) {
  let j = 4 * jdn + 139361631;
  j = j + div(div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
  const i = div(mod(j, 1461), 4) * 5 + 308;
  const gd = div(mod(i, 153), 5) + 1;
  const gm = mod(div(i, 153), 12) + 1;
  const gy = div(j, 1461) - 100100 + div(8 - gm, 6);
  return { gy, gm, gd };
}

function j2d(jy, jm, jd) {
  const r = jalCal(jy);
  return (
    g2d(r.gy, 3, r.march) + (jm - 1) * 31 - div(jm, 7) * (jm - 7) + jd - 1
  );
}

function d2j(jdn) {
  const gy = d2g(jdn).gy;
  let jy = gy - 621;
  const r = jalCal(jy);
  const jdn1f = g2d(gy, 3, r.march);
  let k = jdn - jdn1f;
  let jm;
  let jd;
  if (k >= 0) {
    if (k <= 185) {
      jm = 1 + div(k, 31);
      jd = mod(k, 31) + 1;
      return { jy, jm, jd };
    }
    k -= 186;
  } else {
    jy -= 1;
    k += 179;
    if (r.leap === 1) k += 1;
  }
  jm = 7 + div(k, 30);
  jd = mod(k, 30) + 1;
  return { jy, jm, jd };
}

function gregorianToJalali(gy, gm, gd) {
  return d2j(g2d(gy, gm, gd));
}

function jalaliToGregorian(jy, jm, jd) {
  return d2g(j2d(jy, jm, jd));
}

function isLeapJalaliYear(jy) {
  return jalCal(jy).leap === 0;
}

function jalaliMonthLength(jy, jm) {
  if (jm <= 6) return 31;
  if (jm <= 11) return 30;
  return isLeapJalaliYear(jy) ? 30 : 29;
}

function parseIsoDate(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!match) return null;
  const gy = Number(match[1]);
  const gm = Number(match[2]);
  const gd = Number(match[3]);
  if (gm < 1 || gm > 12 || gd < 1 || gd > 31) return null;
  const d = new Date(Date.UTC(gy, gm - 1, gd));
  if (
    d.getUTCFullYear() !== gy ||
    d.getUTCMonth() + 1 !== gm ||
    d.getUTCDate() !== gd
  ) {
    return null;
  }
  return { gy, gm, gd };
}

function addDaysIso(dateStr, deltaDays) {
  const p = parseIsoDate(dateStr);
  if (!p) return null;
  const d = new Date(Date.UTC(p.gy, p.gm - 1, p.gd + deltaDays));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function weekdayFaFromIso(dateStr) {
  const p = parseIsoDate(dateStr);
  if (!p) return '';
  const d = new Date(Date.UTC(p.gy, p.gm - 1, p.gd, 12, 0, 0));
  const en = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
  }).format(d);
  return WEEKDAYS_FA[en] || en;
}

function formatJalaliFromIso(dateStr) {
  const p = parseIsoDate(dateStr);
  if (!p) return null;
  const j = gregorianToJalali(p.gy, p.gm, p.gd);
  const weekdayFa = weekdayFaFromIso(dateStr);
  return {
    jy: j.jy,
    jm: j.jm,
    jd: j.jd,
    jalaliDate: `${j.jy}-${pad2(j.jm)}-${pad2(j.jd)}`,
    jalaliLabel: `${toFaDigits(j.jd)} ${JALALI_MONTHS[j.jm - 1]} ${toFaDigits(j.jy)}`,
    shortLabel: `${toFaDigits(j.jd)} ${JALALI_MONTHS[j.jm - 1]}`,
    monthName: JALALI_MONTHS[j.jm - 1],
    weekdayFa,
  };
}

function getJalaliMonthRange(monthKey) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || '').trim());
  let jy;
  let jm;
  if (match) {
    jy = Number(match[1]);
    jm = Number(match[2]);
  } else {
    const now = getTehranNowParts();
    jy = now.jy;
    jm = now.jm;
  }
  if (jm < 1 || jm > 12 || jy < 1300 || jy > 1550) {
    const now = getTehranNowParts();
    jy = now.jy;
    jm = now.jm;
  }

  const daysInMonth = jalaliMonthLength(jy, jm);
  const startG = jalaliToGregorian(jy, jm, 1);
  const endG = jalaliToGregorian(jy, jm, daysInMonth);
  const startDate = `${startG.gy}-${pad2(startG.gm)}-${pad2(startG.gd)}`;
  const endDate = `${endG.gy}-${pad2(endG.gm)}-${pad2(endG.gd)}`;

  return {
    monthKey: `${jy}-${pad2(jm)}`,
    jy,
    jm,
    monthName: JALALI_MONTHS[jm - 1],
    monthLabel: `${JALALI_MONTHS[jm - 1]} ${toFaDigits(jy)}`,
    daysInMonth,
    startDate,
    endDate,
  };
}

function shiftJalaliMonth(monthKey, delta) {
  const range = getJalaliMonthRange(monthKey);
  let total = range.jy * 12 + (range.jm - 1) + delta;
  const jy = Math.floor(total / 12);
  const jm = (total % 12) + 1;
  return `${jy}-${pad2(jm)}`;
}

function isWeekendIso(dateStr) {
  return weekdayFaFromIso(dateStr) === 'جمعه';
}

module.exports = {
  TEHRAN_TZ,
  JALALI_MONTHS,
  toFaDigits,
  pad2,
  getTehranNowParts,
  gregorianToJalali,
  jalaliToGregorian,
  jalaliMonthLength,
  parseIsoDate,
  addDaysIso,
  weekdayFaFromIso,
  formatJalaliFromIso,
  getJalaliMonthRange,
  shiftJalaliMonth,
  isWeekendIso,
};
