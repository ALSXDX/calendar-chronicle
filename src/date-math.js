/**
 * 时序册：纯日期数学。所有日期都是“日历日期”，不受运行环境时区或夏令时影响。
 * Instant = { date: 'YYYY-MM-DD', minute: 0..1439 }
 */

export const MINUTES_PER_DAY = 1440;
export const MIN_YEAR = 1;
export const MAX_YEAR = 9999;
export const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

export function pad(value, length = 2) {
    return String(value).padStart(length, '0');
}

export function mod(value, divisor) {
    return ((value % divisor) + divisor) % divisor;
}

export function isLeapYear(year) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year, month) {
    if (month === 2) return isLeapYear(year) ? 29 : 28;
    return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function isValidDate(year, month, day) {
    return Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)
        && year >= MIN_YEAR && year <= MAX_YEAR
        && month >= 1 && month <= 12
        && day >= 1 && day <= daysInMonth(year, month);
}

export function parseISODate(value) {
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(value ?? '').trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    return isValidDate(year, month, day) ? { year, month, day } : null;
}

export function dateFromParts(year, month, day) {
    if (!isValidDate(year, month, day)) return null;
    return { year, month, day };
}

export function formatISODate({ year, month, day }) {
    return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/** 公历日期的连续日编号。1970-01-01 为 0，允许 1..9999 年。 */
export function serialDay(date) {
    let { year: y, month: m, day: d } = typeof date === 'string' ? parseISODate(date) ?? {} : date;
    if (!y) return NaN;
    y -= m <= 2 ? 1 : 0;
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
}

/** serialDay 的逆运算。 */
export function fromSerialDay(serial) {
    let z = serial + 719468;
    const era = Math.floor(z / 146097);
    const doe = z - era * 146097;
    const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    let y = yoe + era * 400;
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const m = mp + (mp < 10 ? 3 : -9);
    y += m <= 2 ? 1 : 0;
    if (y < MIN_YEAR || y > MAX_YEAR) return null;
    return { year: y, month: m, day: d };
}

export function addDays(date, days) {
    const serial = serialDay(date);
    if (!Number.isFinite(serial)) return null;
    return fromSerialDay(serial + days);
}

export function daysBetween(from, to) {
    return serialDay(to) - serialDay(from);
}

/** 0 = 星期日，1 = 星期一 …… 6 = 星期六。 */
export function weekdayIndex(date) {
    return mod(serialDay(date) + 4, 7);
}

export function weekdayName(date) {
    return WEEKDAYS[weekdayIndex(date)];
}

export function compareDates(a, b) {
    return serialDay(a) - serialDay(b);
}

export function sameDate(a, b) {
    return a.year === b.year && a.month === b.month && a.day === b.day;
}

/**
 * 加日历月；若目标月份没有这一天则落到月末（1/31 + 1 月 = 2/28 或 2/29）。
 * 返回 null 表示越界。
 */
export function addMonthsToDate(date, months) {
    if (!date || !Number.isInteger(months)) return null;
    const monthIndex = (date.year - 1) * 12 + (date.month - 1) + months;
    const year = Math.floor(monthIndex / 12) + 1;
    const month = mod(monthIndex, 12) + 1;
    if (year < MIN_YEAR || year > MAX_YEAR) return null;
    const day = Math.min(date.day, daysInMonth(year, month));
    return { year, month, day };
}

export function parseMinuteOfDay(value) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return hour * 60 + minute;
}

export function formatMinuteOfDay(minute) {
    const safe = mod(Math.trunc(minute), MINUTES_PER_DAY);
    return `${pad(Math.floor(safe / 60))}:${pad(safe % 60)}`;
}

export function normalizeInstant(instant) {
    if (!instant) return null;
    const date = typeof instant.date === 'string' ? parseISODate(instant.date) : instant.date;
    if (!date) return null;
    const total = Math.trunc(Number(instant.minute));
    if (!Number.isFinite(total)) return null;
    const dayShift = Math.floor(total / MINUTES_PER_DAY);
    const nextDate = addDays(date, dayShift);
    if (!nextDate) return null;
    return {
        date: formatISODate(nextDate),
        minute: mod(total, MINUTES_PER_DAY),
    };
}

export function makeInstant(date, minute = 0) {
    const parsed = typeof date === 'string' ? parseISODate(date) : date;
    if (!parsed) return null;
    const safeMinute = Math.trunc(Number(minute));
    if (!Number.isFinite(safeMinute)) return null;
    return normalizeInstant({ date: parsed, minute: safeMinute });
}

export function addMinutesToInstant(instant, minutes) {
    if (!instant || !Number.isFinite(minutes)) return null;
    const date = parseISODate(instant.date);
    if (!date) return null;
    return normalizeInstant({ date, minute: instant.minute + Math.trunc(minutes) });
}

export function addMonthsToInstant(instant, months) {
    if (!instant) return null;
    const date = parseISODate(instant.date);
    if (!date) return null;
    const nextDate = addMonthsToDate(date, months);
    if (!nextDate) return null;
    return { date: formatISODate(nextDate), minute: instant.minute };
}

/** 两个时刻之间相差的绝对分钟数（后者减前者）。 */
export function minutesBetween(from, to) {
    return daysBetween(parseISODate(from.date), parseISODate(to.date)) * MINUTES_PER_DAY
        + (to.minute - from.minute);
}

export function sameInstant(a, b) {
    return !!a && !!b && a.date === b.date && a.minute === b.minute;
}

export function compareInstants(a, b) {
    const dateDiff = compareDates(parseISODate(a.date), parseISODate(b.date));
    return dateDiff !== 0 ? dateDiff : a.minute - b.minute;
}

export function formatChineseDate(date) {
    const parsed = typeof date === 'string' ? parseISODate(date) : date;
    if (!parsed) return '';
    return `${parsed.year}年${parsed.month}月${parsed.day}日`;
}

export function formatShortChineseDate(date) {
    const parsed = typeof date === 'string' ? parseISODate(date) : date;
    if (!parsed) return '';
    return `${parsed.month}月${parsed.day}日`;
}

export function periodOfDay(minute) {
    if (minute < 300) return '凌晨';
    if (minute < 480) return '清晨';
    if (minute < 720) return '上午';
    if (minute < 840) return '中午';
    if (minute < 1020) return '下午';
    if (minute < 1200) return '傍晚';
    if (minute < 1380) return '晚上';
    return '深夜';
}

export function formatDuration(totalMinutes) {
    const safe = Math.max(0, Math.round(Number(totalMinutes) || 0));
    if (safe === 0) return '0 分钟';
    const days = Math.floor(safe / MINUTES_PER_DAY);
    const hours = Math.floor((safe % MINUTES_PER_DAY) / 60);
    const minutes = safe % 60;
    return [days ? `${days} 天` : '', hours ? `${hours} 小时` : '', minutes ? `${minutes} 分钟` : '']
        .filter(Boolean)
        .join(' ');
}
