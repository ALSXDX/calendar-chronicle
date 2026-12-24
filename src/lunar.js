/**
 * 农历换算（1900-01-31 至 2100-12-31）。
 *
 * 不使用运行环境的 Intl 中国历：实测部分 ICU 版本会把 2027 年春节算晚一天。
 * 这里改用确定性的农历朔望月历表。
 *
 * 历表来源：solarlunar 2.0.7（https://github.com/yize/solarlunar），ISC License；
 * 历表与算法原作者：Ajing（JJonline@JJonline.Cn）。本文件为适配时序册做了重写。
 */

import {
    daysBetween,
    formatISODate,
    mod,
    parseISODate,
    serialDay,
} from './date-math.js';

const STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
const BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const ZODIAC = ['鼠', '牛', '虎', '兔', '龙', '蛇', '马', '羊', '猴', '鸡', '狗', '猪'];
const LUNAR_MONTH_LABELS = ['正月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '冬月', '腊月'];
const DAY_TENS = ['初', '十', '廿', '三'];
const DAY_DIGITS = ['十', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

export const LUNAR_MIN_YEAR = 1900;
export const LUNAR_MAX_YEAR = 2100;
export const LUNAR_MIN_DATE = '1900-01-31';
export const LUNAR_MAX_DATE = '2100-12-31';

// 农历 1900-2100 年大小月与闰月信息表。低 4 位为闰月月份（0 为无闰月），
// 0x8000..0x10 表示正月至十二月是大月（30 天）还是小月（29 天），0x10000 表示闰月大小。
const LUNAR_INFO = [
    0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2,
    0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977,
    0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970,
    0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950,
    0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557,
    0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0,
    0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0,
    0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6,
    0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570,
    0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x05ac0, 0x0ab60, 0x096d5, 0x092e0,
    0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5,
    0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930,
    0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530,
    0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45,
    0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0,
    0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0,
    0x092e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4,
    0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0,
    0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160,
    0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a4d0, 0x0d150, 0x0f252,
    0x0d520,
];

export function isLunarSupportedYear(year) {
    return Number.isInteger(year) && year >= LUNAR_MIN_YEAR && year <= LUNAR_MAX_YEAR;
}

export function lunarLeapMonth(year) {
    if (!isLunarSupportedYear(year)) return 0;
    return LUNAR_INFO[year - LUNAR_MIN_YEAR] & 0xf;
}

export function lunarLeapDays(year) {
    if (!isLunarSupportedYear(year) || !lunarLeapMonth(year)) return 0;
    return (LUNAR_INFO[year - LUNAR_MIN_YEAR] & 0x10000) ? 30 : 29;
}

export function lunarMonthDays(year, month) {
    if (!isLunarSupportedYear(year) || month < 1 || month > 12) return 0;
    return (LUNAR_INFO[year - LUNAR_MIN_YEAR] & (0x10000 >> month)) ? 30 : 29;
}

export function lunarYearDays(year) {
    if (!isLunarSupportedYear(year)) return 0;
    let sum = 348;
    for (let mask = 0x8000; mask > 0x8; mask >>= 1) {
        if (LUNAR_INFO[year - LUNAR_MIN_YEAR] & mask) sum++;
    }
    return sum + lunarLeapDays(year);
}

export function lunarDayName(day) {
    const value = Math.trunc(Number(day));
    if (!(value >= 1 && value <= 30)) return '';
    if (value === 10) return '初十';
    if (value === 20) return '二十';
    if (value === 30) return '三十';
    const tens = Math.floor(value / 10);
    const ones = value % 10;
    return `${DAY_TENS[tens]}${DAY_DIGITS[ones]}`;
}

export function ganzhiYear(year) {
    const index = mod(Number(year) - 4, 60);
    return `${STEMS[index % 10]}${BRANCHES[index % 12]}`;
}

export function zodiacYear(year) {
    return ZODIAC[mod(Number(year) - 4, 12)];
}

/**
 * @param {string|{year:number,month:number,day:number}} date 公历日期
 * @returns {null|{lunarYear:number,month:number,day:number,isLeap:boolean,monthLabel:string,dayLabel:string,ganzhi:string,zodiac:string,text:string}}
 */
export function getLunarInfo(date) {
    const parsed = typeof date === 'string' ? parseISODate(date) : date;
    if (!parsed) return null;
    const iso = formatISODate(parsed);
    const base = serialDay(LUNAR_MIN_DATE);
    const serial = serialDay(iso);
    const maxSerial = serialDay(LUNAR_MAX_DATE);
    if (serial < base || serial > maxSerial) return null;

    let offset = serial - base;
    let lunarYear = LUNAR_MIN_YEAR;
    while (lunarYear <= LUNAR_MAX_YEAR) {
        const yearLength = lunarYearDays(lunarYear);
        if (offset < yearLength) break;
        offset -= yearLength;
        lunarYear++;
    }
    if (lunarYear > LUNAR_MAX_YEAR) return null;

    const leapMonth = lunarLeapMonth(lunarYear);
    for (let month = 1; month <= 12; month++) {
        const normalDays = lunarMonthDays(lunarYear, month);
        if (offset < normalDays) {
            return buildLunarInfo(lunarYear, month, offset + 1, false);
        }
        offset -= normalDays;
        if (leapMonth === month) {
            const leapDays = lunarLeapDays(lunarYear);
            if (offset < leapDays) {
                return buildLunarInfo(lunarYear, month, offset + 1, true);
            }
            offset -= leapDays;
        }
    }
    return null;
}

function buildLunarInfo(lunarYear, month, day, isLeap) {
    const monthLabel = `${isLeap ? '闰' : ''}${LUNAR_MONTH_LABELS[month - 1]}`;
    const dayLabel = lunarDayName(day);
    const ganzhi = ganzhiYear(lunarYear);
    return {
        lunarYear,
        month,
        day,
        isLeap,
        monthLabel,
        dayLabel,
        ganzhi,
        zodiac: zodiacYear(lunarYear),
        text: `农历${ganzhi}年${monthLabel}${dayLabel}`,
    };
}

export function clearLunarCache() {
    // 保留接口：现在换算为纯算术，没有缓存。
}

void daysBetween;
