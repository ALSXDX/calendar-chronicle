/**
 * 节日簿：公历固定节日、农历传统节日、用户自定义节日。
 * 农历依赖 Intl 中国历；不可用时自动跳过农历节日。
 */

import {
    addDays,
    formatISODate,
    formatShortChineseDate,
    daysBetween,
    parseISODate,
    weekdayName,
} from './date-math.js';
import { getLunarInfo } from './lunar.js';

export const SOLAR_FESTIVALS = [
    { month: 1, day: 1, name: '元旦' },
    { month: 2, day: 14, name: '情人节' },
    { month: 3, day: 8, name: '妇女节' },
    { month: 3, day: 12, name: '植树节' },
    { month: 4, day: 1, name: '愚人节' },
    { month: 5, day: 1, name: '劳动节' },
    { month: 5, day: 4, name: '青年节' },
    { month: 6, day: 1, name: '儿童节' },
    { month: 7, day: 1, name: '建党节' },
    { month: 8, day: 1, name: '建军节' },
    { month: 9, day: 10, name: '教师节' },
    { month: 10, day: 1, name: '国庆节' },
    { month: 12, day: 24, name: '平安夜' },
    { month: 12, day: 25, name: '圣诞节' },
];

export const LUNAR_FESTIVALS = [
    { month: 1, day: 1, name: '春节', aliases: ['过年', '大年初一'] },
    { month: 1, day: 15, name: '元宵节', aliases: ['元宵'] },
    { month: 2, day: 2, name: '龙抬头', aliases: ['二月二'] },
    { month: 5, day: 5, name: '端午节', aliases: ['端午'] },
    { month: 7, day: 7, name: '七夕节', aliases: ['七夕'] },
    { month: 7, day: 15, name: '中元节', aliases: ['中元'] },
    { month: 8, day: 15, name: '中秋节', aliases: ['中秋'] },
    { month: 9, day: 9, name: '重阳节', aliases: ['重阳'] },
    { month: 12, day: 8, name: '腊八节', aliases: ['腊八'] },
    { month: 12, day: 23, name: '小年' },
];

export const DEFAULT_FESTIVAL_CONFIG = Object.freeze({
    solar: true,
    lunar: true,
    custom: Object.freeze([]),
});

/**
 * 解析自定义节日。每行一种：
 *   MM-DD 名称
 *   农历MM-DD 名称
 * 也接受 `MM/DD`、`MM月DD日`、全角连字符。
 */
export function parseCustomFestivals(text) {
    const result = [];
    const errors = [];
    const lines = String(text ?? '').split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
        const raw = lines[index].trim();
        if (!raw || raw.startsWith('#')) continue;
        const match = /^(农历)?\s*(\d{1,2})\s*(?:[-/]|月)\s*(\d{1,2})\s*(?:日)?\s*(?:[=：:|｜]\s*|\s+)(.+)$/.exec(raw);
        if (!match) {
            errors.push(`第 ${index + 1} 行格式应为“MM-DD 节日名”或“农历MM-DD 节日名”`);
            continue;
        }
        const lunar = Boolean(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const name = match[4].trim().replace(/\s+/g, ' ').slice(0, 40);
        if (month < 1 || month > 12 || day < 1 || day > 30 || !name) {
            errors.push(`第 ${index + 1} 行日期或名称无效`);
            continue;
        }
        if (result.length >= 100) {
            errors.push('自定义节日最多 100 条');
            break;
        }
        result.push({ lunar, month, day, name });
    }
    return { festivals: result, errors };
}

export function makeFestivalConfig({ festivalSolar = true, festivalLunar = true, customFestivals = '' } = {}) {
    return {
        solar: festivalSolar !== false,
        lunar: festivalLunar !== false,
        custom: parseCustomFestivals(customFestivals).festivals,
    };
}

function getRawFestivalsForDate(date, config) {
    const parsed = typeof date === 'string' ? parseISODate(date) : date;
    if (!parsed) return [];
    const found = [];
    if (config?.solar !== false) {
        for (const festival of SOLAR_FESTIVALS) {
            if (festival.month === parsed.month && festival.day === parsed.day) {
                found.push({ name: festival.name, type: 'solar' });
            }
        }
    }

    const lunar = config?.lunar !== false ? getLunarInfo(parsed) : null;
    if (lunar) {
        if (!lunar.isLeap) {
            for (const festival of LUNAR_FESTIVALS) {
                if (festival.month === lunar.month && festival.day === lunar.day) {
                    found.push({ name: festival.name, type: 'lunar' });
                }
            }
        }
        // 除夕：明天是农历正月初一。
        const tomorrow = addDays(parsed, 1);
        const nextLunar = tomorrow ? getLunarInfo(tomorrow) : null;
        if (nextLunar && nextLunar.month === 1 && nextLunar.day === 1) {
            found.push({ name: '除夕', type: 'lunar' });
        }
    }

    for (const festival of config?.custom ?? []) {
        if (festival.lunar) {
            if (lunar && !lunar.isLeap && lunar.month === festival.month && lunar.day === festival.day) {
                found.push({ name: festival.name, type: 'customLunar' });
            }
        } else if (festival.month === parsed.month && festival.day === parsed.day) {
            found.push({ name: festival.name, type: 'customSolar' });
        }
    }

    const seen = new Set();
    return found.filter(festival => {
        if (seen.has(festival.name)) return false;
        seen.add(festival.name);
        return true;
    });
}

/** 某一天的所有节日名称（去重）。 */
export function getFestivalsForDate(date, config = DEFAULT_FESTIVAL_CONFIG) {
    return getRawFestivalsForDate(date, config).map(festival => festival.name);
}

/** 所有可识别的节日名 / 别名，长名优先。 */
export function listFestivalNames(config = DEFAULT_FESTIVAL_CONFIG) {
    const entries = [];
    if (config?.solar !== false) {
        for (const festival of SOLAR_FESTIVALS) entries.push({ name: festival.name, canonical: festival.name });
    }
    if (config?.lunar !== false) {
        for (const festival of LUNAR_FESTIVALS) {
            entries.push({ name: festival.name, canonical: festival.name });
            for (const alias of festival.aliases ?? []) entries.push({ name: alias, canonical: festival.name });
        }
        entries.push({ name: '除夕', canonical: '除夕' }, { name: '大年夜', canonical: '除夕' }, { name: '年三十', canonical: '除夕' });
    }
    for (const festival of config?.custom ?? []) {
        entries.push({ name: festival.name, canonical: festival.name });
    }
    const seen = new Set();
    return entries
        .filter(entry => {
            const key = `${entry.name}\u0000${entry.canonical}`;
            if (!entry.name || seen.has(key)) return false;
            seen.add(key);
            return true;
        })
        .sort((a, b) => b.name.length - a.name.length);
}

/**
 * 查找下一个节日。
 * @param {string|object} fromDate 起始公历日期
 * @param {object} config
 * @param {{name?: string, includeToday?: boolean, maxDays?: number}} options
 *        name 可以是正式名或别名；“下一个节日”传入 name='__next__'。
 * @returns {null|{date:string,names:string[],daysAhead:number}}
 */
export function findNextFestival(fromDate, config = DEFAULT_FESTIVAL_CONFIG, { name = null, includeToday = false, maxDays = 400 } = {}) {
    const start = typeof fromDate === 'string' ? parseISODate(fromDate) : fromDate;
    if (!start) return null;
    let canonicalName = null;
    if (name && name !== '__next__') {
        const found = listFestivalNames(config).find(entry => entry.name === name || entry.canonical === name);
        canonicalName = found?.canonical ?? name;
    }
    const firstOffset = includeToday ? 0 : 1;
    for (let offset = firstOffset; offset <= maxDays; offset++) {
        const date = addDays(start, offset);
        if (!date) break;
        const raw = getRawFestivalsForDate(date, config);
        let names = raw.map(festival => festival.name);
        if (canonicalName) {
            names = names.filter(festivalName => festivalName === canonicalName);
        }
        if (names.length > 0) {
            return {
                date: formatISODate(date),
                names,
                daysAhead: offset,
            };
        }
    }
    return null;
}

/**
 * 给界面和提示词用的聚合信息。
 * @returns {{today:string[], next:null|{date:string,names:string[],daysAhead:number,label:string}}}
 */
export function getFestivalOverview(instant, config = DEFAULT_FESTIVAL_CONFIG) {
    const date = typeof instant === 'string' ? parseISODate(instant) : typeof instant?.date === 'string' ? parseISODate(instant.date) : instant;
    if (!date) return { today: [], next: null };
    const today = getFestivalsForDate(date, config);
    const nextRaw = findNextFestival(date, config, { includeToday: false });
    if (!nextRaw) return { today, next: null };
    const nextDate = parseISODate(nextRaw.date);
    const label = `${nextRaw.names.join('、')}（${nextRaw.daysAhead} 天后，${formatShortChineseDate(nextDate)} ${weekdayName(nextDate)}）`;
    return { today, next: { ...nextRaw, label } };
}
