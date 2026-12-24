/**
 * 时序册：从中文自然语言中识别“时间应该流逝多少”。
 *
 * 设计原则：
 *  - 没有时间线索的普通消息，不推进时间。
 *  - 明确说“几天后 / 一个月后 / 半年后 / 到某日”才做日期跳跃。
 *  - “午饭后，过了一会儿”这类活动描写，只按合理的小时 / 分钟推进。
 *  - 计划、假设、疑问、习惯性陈述不自动推进。
 *  - 规则是纯函数，可单元测试；不依赖 LLM 或网络。
 */

import {
    WEEKDAYS,
    addDays,
    compareDates,
    compareInstants,
    dateFromParts,
    daysBetween,
    formatDuration,
    formatISODate,
    isValidDate,
    makeInstant,
    minutesBetween,
    parseISODate,
    sameInstant,
    weekdayIndex,
} from './date-math.js';
import {
    DEFAULT_FESTIVAL_CONFIG,
    findNextFestival,
    listFestivalNames,
} from './festivals.js';
import { applyActions } from './time-engine.js';

// ---------------------------------------------------------------------------
// 中文数字与时长
// ---------------------------------------------------------------------------

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000, 万: 10000 };

export function parseChineseNumber(input) {
    let text = String(input ?? '').trim().replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
    if (!text) return NaN;
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
    if (text === '半') return 0.5;
    if (/^[零〇一二三四五六七八九]+$/.test(text)) {
        if (text.length === 1) return CN_DIGITS[text];
        return Number([...text].map(char => CN_DIGITS[char]).join(''));
    }
    let total = 0;
    let section = 0;
    let number = 0;
    for (const char of text) {
        if (char in CN_DIGITS) {
            number = CN_DIGITS[char];
        } else if (char in CN_UNITS) {
            const unit = CN_UNITS[char];
            if (unit === 10000) {
                total += (section + number) * 10000;
                section = 0;
                number = 0;
            } else {
                if (number === 0) number = 1;
                section += number * unit;
                number = 0;
            }
        } else {
            return NaN;
        }
    }
    return total + section + number;
}

const DURATION_UNITS = ['小时', '钟头', '时辰', '分钟', '刻钟', '星期', '礼拜', '秒钟', '年', '月', '周', '天', '日', '分', '刻', '秒'];
const DURATION_UNIT_SRC = DURATION_UNITS.join('|');
const DURATION_NUM_SRC = '\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百千万]+';
const DURATION_QTY_SRC = `(?:好几|几|数|半|${DURATION_NUM_SRC})`;
const DURATION_COMP_RE = new RegExp(
    `^(?:(?<half>半)(?:个)?|(?<num>${DURATION_QTY_SRC})(?:个)?(?<midHalf>半)?)(?<unit>${DURATION_UNIT_SRC})(?<tailHalf>半)?`,
);

const VAGUE_DEFAULTS = {
    年: { months: 24 },
    月: { months: 3 },
    周: { minutes: 21 * 1440 },
    天: { minutes: 3 * 1440 },
    小时: { minutes: 120 },
    时辰: { minutes: 120 },
    分钟: { minutes: 5 },
    刻: { minutes: 30 },
    秒: { minutes: 1 },
};

function normalizeDurationUnit(unit) {
    switch (unit) {
        case '钟头': return '小时';
        case '星期':
        case '礼拜': return '周';
        case '日': return '天';
        case '刻钟': return '刻';
        case '秒钟': return '秒';
        default: return unit;
    }
}

function durationComponentMeasures(match) {
    const groups = match.groups ?? {};
    const rawUnit = groups.unit;
    const unit = normalizeDurationUnit(rawUnit);
    const qty = groups.num;
    if (['几', '好几', '数'].includes(qty)) {
        const defaults = VAGUE_DEFAULTS[unit] ?? {};
        return { months: defaults.months ?? 0, minutes: defaults.minutes ?? 0 };
    }
    let value;
    if (groups.half) value = 0.5;
    else value = parseChineseNumber(qty);
    if (!Number.isFinite(value)) return { months: 0, minutes: 0 };
    if (groups.midHalf) value += 0.5;
    if (groups.tailHalf) value += 0.5;
    switch (unit) {
        case '年': return { months: value * 12, minutes: 0 };
        case '月': return { months: value, minutes: 0 };
        case '周': return { months: 0, minutes: value * 7 * 1440 };
        case '天': return { months: 0, minutes: value * 1440 };
        case '小时': return { months: 0, minutes: value * 60 };
        case '时辰': return { months: 0, minutes: value * 120 };
        case '分钟': return { months: 0, minutes: value };
        case '刻': return { months: 0, minutes: value * 15 };
        case '秒': return { months: 0, minutes: value / 60 };
        default: return { months: 0, minutes: 0 };
    }
}

/**
 * 从 index 开始读取一个完整时长（支持“一个半小时”“一个月零三天”“两天三小时”等复合写法）。
 */
export function matchDurationAt(text, index) {
    const first = DURATION_COMP_RE.exec(text.slice(index));
    if (!first) return null;
    const parts = [durationComponentMeasures(first)];
    let end = index + first[0].length;
    let lastWasTailHalf = Boolean(first.groups?.tailHalf);
    while (!lastWasTailHalf) {
        let probe = end;
        while (probe < text.length && /[ \t零又]/.test(text[probe])) probe++;
        if (probe >= text.length) break;
        const next = DURATION_COMP_RE.exec(text.slice(probe));
        if (!next) break;
        parts.push(durationComponentMeasures(next));
        end = probe + next[0].length;
        lastWasTailHalf = Boolean(next.groups?.tailHalf);
    }
    let rawMonths = parts.reduce((sum, part) => sum + part.months, 0);
    let minutes = parts.reduce((sum, part) => sum + part.minutes, 0);
    let months = Math.trunc(rawMonths + 1e-9);
    const remainder = Math.max(0, rawMonths - months);
    minutes += remainder * 30 * 1440;
    minutes = Math.round(minutes);
    if (months === 0 && minutes === 0) return null;
    return { start: index, end, months, minutes, raw: text.slice(index, end) };
}

function durationActions(duration) {
    const actions = [];
    if (duration.months) actions.push({ type: 'addMonths', months: duration.months });
    if (duration.minutes) actions.push({ type: 'addMinutes', minutes: duration.minutes });
    return actions;
}

// ---------------------------------------------------------------------------
// 时段与钟点
// ---------------------------------------------------------------------------

const PERIOD_WORDS = ['大清早', '凌晨', '清晨', '早上', '早晨', '一早', '上午', '中午', '正午', '午后', '下午', '傍晚', '黄昏', '日暮', '晚上', '夜晚', '夜里', '深夜', '半夜'];
const PERIOD_PATTERN = PERIOD_WORDS.join('|');
const PERIOD_INFO = {
    凌晨: { minute: 30, wrap: 20 * 60 },
    清晨: { minute: 6 * 60, wrap: 20 * 60 },
    大清早: { minute: 7 * 60, wrap: 20 * 60 },
    一早: { minute: 7 * 60, wrap: 20 * 60 },
    早上: { minute: 7 * 60, wrap: 20 * 60 },
    早晨: { minute: 7 * 60, wrap: 20 * 60 },
    上午: { minute: 9 * 60, wrap: 20 * 60 },
    中午: { minute: 12 * 60, wrap: 20 * 60 },
    正午: { minute: 12 * 60, wrap: 20 * 60 },
    午后: { minute: 13 * 60, wrap: 20 * 60 },
    下午: { minute: 14 * 60, wrap: 20 * 60 },
    傍晚: { minute: 18 * 60, wrap: null },
    黄昏: { minute: 18 * 60, wrap: null },
    日暮: { minute: 18 * 60, wrap: null },
    晚上: { minute: 20 * 60, wrap: null },
    夜晚: { minute: 20 * 60, wrap: null },
    夜里: { minute: 21 * 60, wrap: null },
    深夜: { minute: 23 * 60, wrap: null },
    半夜: { minute: 0, wrap: 18 * 60 },
};

function isPotentialClockStart(char) {
    return /[0-9零〇一二两三四五六七八九十]/.test(char)
        || PERIOD_WORDS.some(word => word[0] === char);
}

function minuteToken(value) {
    if (/^\d+$/.test(value)) return Number(value);
    return parseChineseNumber(value);
}

/**
 * 在 index 处匹配“时段（可省略）+ 钟点”或“纯时段”。
 * @returns {null|{start:number,end:number,raw:string,minute:number,explicitClock:boolean,period:string|null,wrapIfCurrentAtOrAfter:number|null}}
 */
function matchTimeOfDaySpec(text, index, { allowPeriodOnly = true } = {}) {
    const start = index;
    let pos = index;
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (text[pos] === '的') {
        pos++;
        while (pos < text.length && /\s/.test(text[pos])) pos++;
    }

    let period = null;
    const periodMatch = new RegExp(`^(?:${PERIOD_PATTERN})`).exec(text.slice(pos));
    if (periodMatch) {
        period = periodMatch[0];
        pos += period.length;
        while (pos < text.length && /\s/.test(text[pos])) pos++;
    }

    const rest = text.slice(pos);
    let hour = null;
    let minute = 0;
    let explicitClock = false;
    const colon = /^(?<hour>\d{1,2}):(?<minute>\d{1,2})(?!\d)/.exec(rest);
    if (colon) {
        hour = Number(colon.groups.hour);
        minute = Number(colon.groups.minute);
        pos += colon[0].length;
        explicitClock = true;
    } else {
        const point = /^(?<hour>\d{1,2}|[零〇一二两三四五六七八九十]{1,3})(?:点|时)(?:(?<half>半)|(?<quarter>一刻|三刻)|(?<minute>\d{1,2}|[零〇一二两三四五六七八九十]{1,3})(?:分钟|分)?|整)?/.exec(rest);
        if (point) {
            const rawHour = point.groups.hour;
            hour = /^\d+$/.test(rawHour) ? Number(rawHour) : parseChineseNumber(rawHour);
            pos += point[0].length;
            explicitClock = true;
            if (point.groups.half) minute = 30;
            else if (point.groups.quarter) minute = point.groups.quarter === '一刻' ? 15 : 45;
            else if (point.groups.minute) minute = minuteToken(point.groups.minute);
            else minute = 0;
        }
    }

    if (!explicitClock) {
        if (!allowPeriodOnly || !period) return null;
        const info = PERIOD_INFO[period];
        if (!info) return null;
        return {
            start,
            end: pos,
            raw: text.slice(start, pos),
            minute: info.minute,
            explicitClock: false,
            period,
            wrapIfCurrentAtOrAfter: info.wrap ?? null,
        };
    }

    if (!Number.isFinite(hour) || hour < 0 || hour > 24 || !Number.isFinite(minute) || minute < 0 || minute > 59) return null;
    if (hour === 24) hour = 0;

    if (period) {
        if (['下午', '傍晚', '黄昏', '日暮', '晚上', '夜晚', '夜里', '深夜'].includes(period)) {
            if (hour >= 1 && hour <= 11) hour += 12;
            else if (hour === 12 && ['晚上', '夜晚', '夜里', '深夜'].includes(period)) hour = 0;
        } else if (period === '中午' || period === '正午') {
            if (hour >= 1 && hour <= 5) hour += 12;
        } else if (period === '凌晨' && hour === 12) {
            hour = 0;
        }
    }
    if (hour < 0 || hour > 23) return null;
    const total = hour * 60 + minute;
    let wrap = null;
    if (['凌晨', '清晨', '大清早', '一早', '早上', '早晨', '上午', '中午', '正午', '午后', '下午'].includes(period)) {
        wrap = 20 * 60;
    } else if (['傍晚', '黄昏', '日暮', '晚上', '夜晚', '夜里', '深夜'].includes(period) && total === 0) {
        wrap = 18 * 60;
    }
    return {
        start,
        end: pos,
        raw: text.slice(start, pos),
        minute: total,
        explicitClock: true,
        period,
        wrapIfCurrentAtOrAfter: wrap,
    };
}

// ---------------------------------------------------------------------------
// 切句：疑问整句不自动推进
// ---------------------------------------------------------------------------

function normalizeText(raw) {
    return String(raw ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
        .replace(/[：]/g, ':')
        .replace(/[\u00a0\u3000]/g, ' ');
}

const CLAUSE_BOUNDARY = /[，,。！？!?；;、…\n\r]/;
const SENTENCE_END = /[。！？!?]/;

function splitClauses(text) {
    const sentences = [];
    let sentenceStart = 0;
    for (let i = 0; i < text.length; i++) {
        if (SENTENCE_END.test(text[i])) {
            sentences.push(text.slice(sentenceStart, i + 1));
            sentenceStart = i + 1;
        }
    }
    if (sentenceStart < text.length) sentences.push(text.slice(sentenceStart));

    const clauses = [];
    for (const sentence of sentences) {
        const trimmed = sentence.trimEnd();
        const isQuestion = /[?？]$/.test(trimmed);
        let clauseStart = 0;
        for (let i = 0; i < sentence.length; i++) {
            if (CLAUSE_BOUNDARY.test(sentence[i])) {
                if (i > clauseStart) {
                    clauses.push({ text: sentence.slice(clauseStart, i), delimiter: sentence[i], isQuestion });
                }
                clauseStart = i + 1;
            }
        }
        if (clauseStart < sentence.length) {
            clauses.push({ text: sentence.slice(clauseStart), delimiter: '', isQuestion });
        }
    }
    return clauses;
}

// ---------------------------------------------------------------------------
// 守卫
// ---------------------------------------------------------------------------

const PLAN_GUARD = /(?:打算|计划|决定|约定|约好|预计|预订|希望|梦想|盼着|期待|盘算|谋划|准备(?:在|于|到)?(?!了)|想要(?:在|于|到)?)[^。！？；\n]{0,12}$/;
const CONDITIONAL_CLAUSE = /^\s*(?:如果|要是|假如|假设|万一|倘若|若是|幻想|想象|梦到|梦见)/;
const HABIT_CLAUSE = /^\s*(?:每天|每日|每晚|每年|每周|平时|一般|通常|向来|总是|经常|常常|每逢)/;
const HABIT_GUARD = /(?:喜欢|爱|习惯|经常|总是|常常|通常|平时|一般|每天|每晚|每日|每周|每个月|从不|向来|一向)[^，。！？\n]{0,16}$/;
const NEGATION_GUARD = /(?:没|没有|未|不|别|不要|不想|不去|不打算|还没|尚未|无需|不用|不曾|并非|不是|不到|不足|不满)[^，。！？\n]{0,5}$/;
const PAST_GUARD = /(?:昨天|昨日|前天|昨晚|昨夜|刚才|刚刚|之前|以前|上次|那次|当时|那时|那天|早些时候)[^，。！？\n]{0,10}$/;
const SKIP_TYPES = new Set(['relativeSuffix', 'relativePrefix', 'calendarRelative', 'date', 'weekday', 'dayShift', 'period', 'clock', 'festival', 'mealAnchor']);
const INFERENCE_TYPES = new Set(['activity', 'activityShort', 'shortCue', 'shortCueBare']);

// ---------------------------------------------------------------------------
// 各类候选
// ---------------------------------------------------------------------------

function compact(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function addCandidate(list, candidate) {
    if (!candidate || !Array.isArray(candidate.actions) || candidate.actions.length === 0) return;
    if (!(candidate.end > candidate.start)) return;
    list.push(candidate);
}

function collectDurationCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const manual = ctx.mode === 'manual';
    const occurrences = [];
    for (let i = 0; i < text.length;) {
        const found = matchDurationAt(text, i);
        if (found) {
            occurrences.push(found);
            i = found.end;
        } else {
            i++;
        }
    }

    for (const occurrence of occurrences) {
        const duration = { months: occurrence.months, minutes: occurrence.minutes };
        const actions = durationActions(duration);
        if (!actions.length) continue;
        const before = text.slice(0, occurrence.start);
        const after = text.slice(occurrence.end);

        const suffix = /^(?:的(?:时间|光阴|工夫))?\s*(?:(?:已经)?过去(?:了)?|过后|之后|以后|后)/.exec(after);
        if (suffix) {
            addCandidate(candidates, {
                start: occurrence.start,
                end: occurrence.end + suffix[0].length,
                type: 'relativeSuffix',
                priority: 90,
                label: compact(text.slice(occurrence.start, occurrence.end + suffix[0].length)),
                actions,
            });
            continue;
        }

        const prefix = /(?:又|已经|大约|大概|差不多|将近|整整|足足|足足有|约莫)?(?:已经过去了|又过去了|过去了|经过了|度过了|熬过了|过了|度过|熬过)\s*$/.exec(before);
        if (prefix) {
            const beforePrefix = before.slice(0, prefix.index);
            if (/(?:超|越|多|长|远|余|不止)$/.test(beforePrefix)) continue;
            addCandidate(candidates, {
                start: prefix.index,
                end: occurrence.end,
                type: 'relativePrefix',
                priority: 89,
                label: compact(text.slice(prefix.index, occurrence.end)),
                actions,
            });
            continue;
        }

        if (manual) {
            addCandidate(candidates, {
                start: occurrence.start,
                end: occurrence.end,
                type: 'relativeBare',
                priority: 87,
                label: compact(occurrence.raw),
                actions,
            });
            continue;
        }

        const spentRegex = /(?:聊|谈|说|讲|等|走|跑|睡|看|读|学|写|坐|站|忙|干|做|玩|逛|喝|吃|洗|收拾|准备|工作|休息|散步|锻炼|运动|排队|堵车|开车|骑车|坐车|飞行|加班|上课|开会|复习|练习|折腾|哭|笑|思考|观察|寻找|搜|查|处理|打扫|拖地|扫地|钓鱼|画画|弹琴|练琴|练字|打游戏|打牌|下棋|购物|逛街|采购|搬|搬运|花|用|耗|浪费|熬|上|开|骑|坐|飞|游|唱|跳|打|下|弹|画|写|读|赌|搏|拼)(?:了|过|着|完)(?:\s*(?:大约|大概|差不多|将近|近|整整|足足|足足有|约|有|快要|快))?\s*$/;
        const spent = spentRegex.exec(before);
        if (spent) {
            addCandidate(candidates, {
                start: spent.index,
                end: occurrence.end,
                type: 'activityDuration',
                priority: 80,
                label: compact(text.slice(spent.index, occurrence.end)),
                actions,
            });
        }
    }
}

function resolveDateTarget(currentInstant, month, day, year, spec) {
    const current = parseISODate(currentInstant.date);
    const explicitClock = spec?.explicitClock || spec?.period;
    const minutes = spec ? spec.minute : currentInstant.minute;
    if (year) {
        if (!isValidDate(year, month, day)) return null;
        const date = dateFromParts(year, month, day);
        return { date, minute: minutes };
    }
    const manual = false;
    for (let offset = 0; offset <= 8; offset++) {
        const candidateYear = current.year + offset;
        if (!isValidDate(candidateYear, month, day)) continue;
        const date = dateFromParts(candidateYear, month, day);
        const cmp = compareDates(date, current);
        if (cmp > 0) return { date, minute: minutes };
        if (cmp === 0) {
            if (!explicitClock) return { date, minute: minutes };
            if (minutes > currentInstant.minute) return { date, minute: minutes };
            if (manual) return { date, minute: minutes };
            continue;
        }
    }
    return null;
}

function collectDateCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const manual = ctx.mode === 'manual';
    const current = parseISODate(ctx.instant.date);
    const rawCandidates = [];

    let match;
    const cnRegex = /(?:(?<year>\d{4}|[零〇一二三四五六七八九]{4})年)?(?<month>\d{1,2}|[一二三四五六七八九十]{1,3})月(?<day>\d{1,2}|[一二三四五六七八九十]{1,3})(?:日|号)/g;
    while ((match = cnRegex.exec(text))) {
        const yearText = match.groups.year;
        const year = yearText ? parseChineseNumber(yearText) : null;
        const month = parseChineseNumber(match.groups.month);
        const day = parseChineseNumber(match.groups.day);
        rawCandidates.push({ start: match.index, end: match.index + match[0].length, year, month, day, raw: match[0] });
    }
    const isoRegex = /(?<!\d)(?<year>\d{4})[-/](?<month>\d{1,2})[-/](?<day>\d{1,2})(?!\d)/g;
    while ((match = isoRegex.exec(text))) {
        rawCandidates.push({
            start: match.index,
            end: match.index + match[0].length,
            year: Number(match.groups.year),
            month: Number(match.groups.month),
            day: Number(match.groups.day),
            raw: match[0],
        });
    }

    // 同一位置可能被两种正则同时命中，保留更长的。
    const unique = [];
    for (const raw of rawCandidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))) {
        if (unique.some(other => other.start === raw.start && other.end === raw.end)) continue;
        unique.push(raw);
    }

    for (const raw of unique) {
        if (!Number.isFinite(raw.month) || !Number.isFinite(raw.day) || raw.month < 1 || raw.month > 12 || raw.day < 1 || raw.day > 31) continue;
        let spec = matchTimeOfDaySpec(text, raw.end, { allowPeriodOnly: true });
        if (spec && !(spec.explicitClock || spec.period)) spec = null;
        const end = spec?.end ?? raw.end;
        const target = resolveDateTarget(ctx.instant, raw.month, raw.day, raw.year || null, spec);
        if (!target) continue;

        const prefix = text.slice(0, raw.start);
        const atStart = /^[\s"'“”‘’*（(【\[]*$/.test(prefix);
        const arrival = /(?:到了|到|直到|直至|跳到|快进到|时间来到|时间到了|已是|已经是|转眼(?:间)?(?:到了|已是)?|一晃(?:到了|已是)?|不知不觉(?:到了|已是)?|来到|等到)\s*$/.test(prefix);
        let dropReason = null;
        if (!manual && !atStart && !arrival) dropReason = 'context';

        addCandidate(candidates, {
            start: raw.start,
            end,
            type: 'date',
            priority: 100,
            label: compact(raw.raw + (spec?.raw ?? '')),
            actions: [{
                type: 'setInstant',
                date: formatISODate(target.date),
                minute: target.minute,
                forwardOnly: !manual,
            }],
            dropReason,
        });
    }
    void current;
}

const WEEKDAY_NUMBER = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7 };

function collectWeekdayCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const manual = ctx.mode === 'manual';
    const current = parseISODate(ctx.instant.date);
    const currentMon = (weekdayIndex(current) + 6) % 7;
    const regex = /(?<!上)(?<prefix>下下|下个|下|这个|这|本)?(?:周|星期|礼拜)(?<wd>[一二三四五六日天1-7])/g;
    let match;
    while ((match = regex.exec(text))) {
        const targetMon = WEEKDAY_NUMBER[match.groups.wd] - 1;
        const prefix = match.groups.prefix ?? '';
        let days;
        if (prefix === '下' || prefix === '下个') days = 7 - currentMon + targetMon;
        else if (prefix === '下下') days = 14 - currentMon + targetMon;
        else if (prefix === '这' || prefix === '这个' || prefix === '本') days = targetMon - currentMon;
        else days = (targetMon - currentMon + 7) % 7;
        if (days < 0) continue;

        let spec = matchTimeOfDaySpec(text, match.index + match[0].length, { allowPeriodOnly: true });
        if (spec && !(spec.explicitClock || spec.period)) spec = null;
        const end = spec?.end ?? match.index + match[0].length;
        const actions = [];
        if (days > 0) actions.push({ type: 'addMinutes', minutes: days * 1440 });
        if (spec) {
            if (days > 0) actions.push({ type: 'setClockExact', minute: spec.minute });
            else actions.push({ type: 'setClockForward', minute: spec.minute });
        }
        if (!actions.length) continue;
        addCandidate(candidates, {
            start: match.index,
            end,
            type: 'weekday',
            priority: 92,
            label: compact(text.slice(match.index, end)),
            actions,
            dropReason: null,
        });
        void manual;
    }
}

const DAY_SHIFT_CORES = [
    ['大后天', 3, null],
    ['后天', 2, null],
    ['后日', 2, null],
    ['明天', 1, null],
    ['明日', 1, null],
    ['明儿', 1, null],
    ['明早', 1, 7 * 60],
    ['明晚', 1, 20 * 60],
    ['第二天', 1, null],
    ['次日', 1, null],
    ['翌日', 1, null],
    ['隔天', 1, null],
    ['转天', 1, null],
];
const DAY_SHIFT_PATTERN = DAY_SHIFT_CORES.map(entry => entry[0]).join('|');

function collectDayShiftCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const regex = new RegExp(`(?:${DAY_SHIFT_PATTERN})`, 'g');
    let match;
    while ((match = regex.exec(text))) {
        const core = DAY_SHIFT_CORES.find(entry => entry[0] === match[0]);
        if (!core) continue;
        const [, dayDelta, defaultMinute] = core;
        let spec = matchTimeOfDaySpec(text, match.index + match[0].length, { allowPeriodOnly: true });
        if (spec && !(spec.explicitClock || spec.period)) spec = null;
        const end = spec?.end ?? match.index + match[0].length;
        const actions = [{ type: 'addMinutes', minutes: dayDelta * 1440 }];
        if (spec) actions.push({ type: 'setClockExact', minute: spec.minute });
        else if (defaultMinute != null) actions.push({ type: 'setClockExact', minute: defaultMinute });
        addCandidate(candidates, {
            start: match.index,
            end,
            type: 'dayShift',
            priority: 95,
            label: compact(text.slice(match.index, end)),
            actions,
            dropReason: null,
        });
    }
}

function collectCalendarRelativeCandidates(clause, ctx, candidates) {
    const regex = /下下个月|下下月|下个月|下月|明年|下一年|下个年头/g;
    let match;
    while ((match = regex.exec(clause.text))) {
        const months = /^下下/.test(match[0]) ? 2 : /^明年|^下一年|^下个年头/.test(match[0]) ? 12 : 1;
        addCandidate(candidates, {
            start: match.index,
            end: match.index + match[0].length,
            type: 'calendarRelative',
            priority: 90,
            label: match[0],
            actions: [{ type: 'addMonths', months }],
        });
    }
}

function collectTodayCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const regex = /今天|今日|今早|今晨|今晚|今夜/g;
    let match;
    while ((match = regex.exec(text))) {
        const core = match[0];
        let spec = matchTimeOfDaySpec(text, match.index + core.length, { allowPeriodOnly: true });
        if (spec && !(spec.explicitClock || spec.period)) spec = null;
        const end = spec?.end ?? match.index + core.length;
        const action = { type: 'setClockForward' };
        let hasAction = false;

        if (core === '今晚' || core === '今夜') {
            if (!spec) {
                action.minute = 20 * 60;
                hasAction = true;
            } else if (spec.explicitClock && !spec.period) {
                const hour = Math.floor(spec.minute / 60);
                const minute = spec.minute % 60;
                if (hour >= 1 && hour <= 11) {
                    action.minute = (hour + 12) * 60 + minute;
                } else if (hour === 12 || hour === 0) {
                    action.minute = 0;
                    action.wrapIfCurrentAtOrAfter = 0;
                } else {
                    action.minute = spec.minute;
                }
                hasAction = true;
            } else {
                action.minute = spec.minute;
                if (spec.minute < 6 * 60) action.wrapIfCurrentAtOrAfter = 0;
                hasAction = true;
            }
        } else if (core === '今早' || core === '今晨') {
            action.minute = spec ? spec.minute : 7 * 60;
            hasAction = true;
        } else if (spec) {
            // “今天下午三点”只表示今天，不跨到明天。
            action.minute = spec.minute;
            hasAction = true;
        }

        if (!hasAction) continue;
        addCandidate(candidates, {
            start: match.index,
            end,
            type: 'period',
            priority: 76,
            label: compact(text.slice(match.index, end)),
            actions: [action],
            dropReason: null,
        });
    }
}

function collectPeriodCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const manual = ctx.mode === 'manual';

    const specials = [
        { regex: /天亮了|天光大亮|东方既白|东方泛白|晨光熹微/g, label: '天亮了', action: { type: 'setClockForward', minute: 6 * 60 + 30, wrapIfCurrentAtOrAfter: 20 * 60 } },
        { regex: /天黑了|夜幕降临|夜色降临|入夜了?|入夜/g, label: '天黑了', action: { type: 'setClockForward', minute: 19 * 60, minCurrentMinute: 15 * 60 } },
        { regex: /天色(?:渐晚|已晚|晚了|渐暗|暗了下来|暗了|渐渐暗了下来)/g, label: '天色渐晚', action: { type: 'setClockForward', minute: 18 * 60, minCurrentMinute: 15 * 60 } },
    ];
    for (const special of specials) {
        let match;
        while ((match = special.regex.exec(text))) {
            addCandidate(candidates, {
                start: match.index,
                end: match.index + match[0].length,
                type: 'period',
                priority: 74,
                label: match[0],
                actions: [special.action],
            });
        }
    }

    const cueRegex = /已经是|已经到了|已到|已至|已是|已经|直到|直至|转眼间到了|转眼间|转眼到了|转眼|一晃到了|一晃|不知不觉到了|不知不觉|时间来到|时间到了|来到|等到|到了|到/g;
    let cue;
    while ((cue = cueRegex.exec(text))) {
        const spec = matchTimeOfDaySpec(text, cue.index + cue[0].length, { allowPeriodOnly: true });
        if (!spec) continue;
        if (cue[0] === '到' && !spec.explicitClock) {
            const trailing = text.slice(spec.end);
            if (!/^\s*(?:了|时分|时候|左右|之时)?\s*$/.test(trailing)) continue;
        }
        const action = spec.explicitClock
            ? { type: 'setClockForward', minute: spec.minute, ...(spec.wrapIfCurrentAtOrAfter != null ? { wrapIfCurrentAtOrAfter: spec.wrapIfCurrentAtOrAfter } : {}) }
            : {
                type: 'setClockForward',
                minute: PERIOD_INFO[spec.period].minute,
                ...(PERIOD_INFO[spec.period].wrap != null ? { wrapIfCurrentAtOrAfter: PERIOD_INFO[spec.period].wrap } : {}),
            };
        addCandidate(candidates, {
            start: cue.index,
            end: spec.end,
            type: 'period',
            priority: 73,
            label: compact(text.slice(cue.index, spec.end)),
            actions: [action],
            dropReason: null,
        });
        cueRegex.lastIndex = Math.max(cueRegex.lastIndex, spec.end);
    }

    // 句首（或分句首）的独立时段：“傍晚，我们回到家。”
    const leading = /^[\s"'“”‘’*（(【\[]*/.exec(text);
    const at = leading ? leading[0].length : 0;
    const bare = matchTimeOfDaySpec(text, at, { allowPeriodOnly: true });
    if (bare && !bare.explicitClock) {
        const trailing = text.slice(bare.end);
        const validTrailing = manual || /^(?:了|时分|时候|左右)?\s*$/.test(trailing);
        if (validTrailing) {
            const info = PERIOD_INFO[bare.period];
            addCandidate(candidates, {
                start: at,
                end: bare.end,
                type: 'period',
                priority: 72,
                label: bare.raw.trim(),
                actions: [{
                    type: 'setClockForward',
                    minute: info.minute,
                    ...(info.wrap != null ? { wrapIfCurrentAtOrAfter: info.wrap } : {}),
                }],
            });
        }
    }
}

function collectClockCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const manual = ctx.mode === 'manual';
    for (let i = 0; i < text.length; i++) {
        if (!isPotentialClockStart(text[i])) continue;
        const spec = matchTimeOfDaySpec(text, i, { allowPeriodOnly: false });
        if (!spec || !spec.explicitClock) continue;
        const prefix = text.slice(0, i);
        const atStart = /^[\s"'“”‘’*（(【\[]*$/.test(prefix);
        const arrival = /(?:到了|直到|直至|已是|已经是|已经|时间来到|时间到了|转眼(?:间)?(?:到了|已是)?|一晃(?:到了)?|不知不觉(?:到了|已是)?|来到|等到|到)\s*$/.test(prefix);
        if (manual || atStart || spec.period || arrival) {
            addCandidate(candidates, {
                start: i,
                end: spec.end,
                type: 'clock',
                priority: 85,
                label: compact(spec.raw),
                actions: [{
                    type: 'setClockForward',
                    minute: spec.minute,
                    ...(spec.wrapIfCurrentAtOrAfter != null ? { wrapIfCurrentAtOrAfter: spec.wrapIfCurrentAtOrAfter } : {}),
                }],
            });
        }
        i = spec.end - 1;
    }
}

function collectFestivalCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const manual = ctx.mode === 'manual';
    const names = listFestivalNames(ctx.festivalConfig ?? DEFAULT_FESTIVAL_CONFIG);
    const alternatives = names.map(entry => entry.name);
    alternatives.push('下一个节日', '下个节日', '最近的节日', '下一个节庆');
    alternatives.sort((a, b) => b.length - a.length);
    const regex = new RegExp(alternatives.filter(Boolean).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    let match;
    while ((match = regex.exec(text))) {
        const foundName = match[0];
        const prefix = text.slice(0, match.index);
        const arrival = /(?:到|等到|直到|直至|跳到|快进到|时间来到|时间到了|转眼(?:间)?(?:到了|已是)?|一晃(?:到了)?|不知不觉(?:到了)?|终于到了|到了)\s*$/.test(prefix);
        let dropReason = null;
        if (!manual && !arrival) dropReason = 'context';
        const isNext = ['下一个节日', '下个节日', '最近的节日', '下一个节庆'].includes(foundName);
        const target = findNextFestival(ctx.instant.date, ctx.festivalConfig ?? DEFAULT_FESTIVAL_CONFIG, {
            name: isNext ? '__next__' : foundName,
            includeToday: true,
        });
        if (!target) continue;
        let spec = matchTimeOfDaySpec(text, match.index + match[0].length, { allowPeriodOnly: true });
        if (spec && !(spec.explicitClock || spec.period)) spec = null;
        const targetDate = parseISODate(target.date);
        const minute = spec ? spec.minute : ctx.instant.minute;
        const end = spec?.end ?? match.index + match[0].length;
        addCandidate(candidates, {
            start: match.index,
            end,
            type: 'festival',
            priority: 94,
            label: compact(text.slice(match.index, end)),
            actions: [{
                type: 'setInstant',
                date: formatISODate(targetDate),
                minute,
                forwardOnly: !manual,
            }],
            dropReason,
        });
    }
}

const MEAL_TARGETS = [
    { pattern: /宵夜|夜宵/, minute: 22 * 60 },
    { pattern: /早/, minute: 8 * 60 },
    { pattern: /午/, minute: 13 * 60 },
    { pattern: /晚/, minute: 19 * 60 },
];
const MEAL_ANCHOR_PATTERNS = [
    /(?:早饭|早餐|午饭|午餐|中饭|晚饭|晚餐|夜宵|宵夜)(?:过后|之后|以后|后)/g,
    /(?:吃|用)(?:完|好|毕)(?:了)?(?:早饭|早餐|午饭|午餐|中饭|晚饭|晚餐|夜宵|宵夜)(?:了|过后|之后|以后|后)?/g,
    /(?:早饭|早餐|午饭|午餐|中饭|晚饭|晚餐|夜宵|宵夜)(?:已经|已)?(?:吃|用)(?:完|好|毕)(?:了)?(?:了|过后|之后|以后|后)?/g,
];

function collectMealCandidates(clause, ctx, candidates) {
    const text = clause.text;
    for (const pattern of MEAL_ANCHOR_PATTERNS) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(text))) {
            const meal = MEAL_TARGETS.find(entry => entry.pattern.test(match[0]));
            if (!meal) continue;
            addCandidate(candidates, {
                start: match.index,
                end: match.index + match[0].length,
                type: 'mealAnchor',
                priority: 65,
                label: compact(match[0]),
                actions: [{ type: 'setClockForward', minute: meal.minute }],
            });
        }
    }
}

const SHORT_VALUES = {
    一会儿: 15,
    一会: 15,
    一小会儿: 10,
    一小会: 10,
    不一会儿: 15,
    不大一会儿: 15,
    好一会儿: 30,
    好一会: 30,
    片刻: 10,
    半晌: 30,
    良久: 30,
    许久: 30,
    一阵子: 30,
    一阵: 20,
    没多久: 15,
    没过多久: 15,
    不久: 15,
};
const SHORT_WORD_SRC = '一小会儿|一小会|不一会儿|不大一会儿|好一会儿|好一会|一会儿|一会|片刻|半晌|良久|许久|一阵子|一阵';

function shortCueValue(word) {
    if (SHORT_VALUES[word] != null) return SHORT_VALUES[word];
    return 15;
}

function collectShortCueCandidates(clause, ctx, candidates) {
    const text = clause.text;
    const manual = ctx.mode === 'manual';
    const patterns = [
        { regex: new RegExp(`(?:又过了|已经过了|大约过了|大概过了|约莫过了|过了|又经过了|经过了)\\s*(?<w>${SHORT_WORD_SRC})`, 'g'), kind: 'prefix' },
        { regex: new RegExp(`(?<w>${SHORT_WORD_SRC})\\s*(?<suf>过去了|过去|之后|以后|过后|后)`, 'g'), kind: 'suffix' },
        { regex: /(?<w>没过多久|没多久|不一会儿|不大一会儿|没过一会儿|不一会儿的工夫)/g, kind: 'standalone' },
    ];
    for (const { regex, kind } of patterns) {
        let match;
        while ((match = regex.exec(text))) {
            const word = match.groups.w;
            const value = shortCueValue(word);
            if (!value) continue;
            addCandidate(candidates, {
                start: match.index,
                end: match.index + match[0].length,
                type: kind === 'standalone' ? 'shortCueBare' : 'shortCue',
                priority: kind === 'standalone' ? 61 : 60,
                label: compact(match[0]),
                actions: [{ type: 'addMinutes', minutes: value }],
            });
        }
    }

    const activityRegex = new RegExp(`(?:聊|谈|说|讲|坐|等|站|看|读|写|学|练|玩|逛|走|散步|忙|做|干|吃|喝|听|想|发|休息|睡|排队|找|搜|洗|收拾)(?:了|着|过|完)?\\s*(?<w>好一会儿|好一会|一小会儿|一小会|一会儿|一会|片刻|半晌|良久|许久|一阵子|一阵)(?:书|茶|天|觉|呆|街|路|步|忙|队|歌|电视|手机)?`, 'g');
    let match;
    while ((match = activityRegex.exec(text))) {
        const value = shortCueValue(match.groups.w);
        addCandidate(candidates, {
            start: match.index,
            end: match.index + match[0].length,
            type: 'activityShort',
            priority: 58,
            label: compact(match[0]),
            actions: [{ type: 'addMinutes', minutes: value }],
        });
    }

    if (manual) {
        const bareRegex = new RegExp(`(?<w>${SHORT_WORD_SRC})`, 'g');
        while ((match = bareRegex.exec(text))) {
            addCandidate(candidates, {
                start: match.index,
                end: match.index + match[0].length,
                type: 'shortCueBare',
                priority: 50,
                label: match[0],
                actions: [{ type: 'addMinutes', minutes: shortCueValue(match.groups.w) }],
            });
        }
    }
}

const ACTIVITY_RULES = [
    { regex: /(?:去|要|准备|开始|正在|先)?泡(?:了个|了|个|一下|一个)?(?:热水澡|冷水澡|澡)(?:了|去)?/g, minutes: 45 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:(?:洗|冲)(?:了个|了|个|一下|一个)?(?:热水澡|冷水澡|澡)|沐浴)(?:了|去)?/g, minutes: 30 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:做饭|煮饭|做菜|烧菜|下厨|做(?:早|午|晚|夜)?(?:饭|餐)|做了(?:顿)?(?:饭|菜))(?:了|去)?/g, minutes: 45 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:吃|用)(?:了一顿|了顿|了个|了|过|个|顿)?(?:早|午|晚|夜)?(?:饭|餐)(?:了|去)?/g, minutes: 30 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:睡(?:了|个|了个|了一个)?午觉|午睡|午休|小憩)(?:了|去|一下)?/g, minutes: 45 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:打个盹|打个瞌睡|眯一会儿|眯一会)(?:儿|了|去)?/g, minutes: 20 },
    { regex: /睡(?:了)?一(?:整)?(?:夜|晚|宿)(?:觉)?(?:了|去)?/g, minutes: 480 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:刷牙洗脸|洗脸刷牙|洗漱|梳洗|刮胡子)(?:了|去|一下)?/g, minutes: 15 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:化妆|补妆|换衣服|换装|更衣|打扮)(?:了|去|一下)?/g, minutes: 15 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:散步|遛狗|遛弯|兜风)(?:了|去|一下)?/g, minutes: 30 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:锻炼|健身|跑步|晨跑|夜跑|做运动)(?:了|去|一下|一会)?/g, minutes: 45 },
    { regex: /(?:去|要|准备|开始|正在|先)?(?:收拾行李|收拾房间|收拾东西|收拾屋子|整理房间|整理行李|打扫房间)(?:了|去|一下)?/g, minutes: 20 },
];

function collectActivityCandidates(clause, ctx, candidates) {
    const text = clause.text;
    for (const rule of ACTIVITY_RULES) {
        rule.regex.lastIndex = 0;
        let match;
        while ((match = rule.regex.exec(text))) {
            addCandidate(candidates, {
                start: match.index,
                end: match.index + match[0].length,
                type: 'activity',
                priority: 40,
                label: compact(match[0]),
                actions: [{ type: 'addMinutes', minutes: rule.minutes }],
            });
        }
    }
}

// ---------------------------------------------------------------------------
// 选择、守卫与应用
// ---------------------------------------------------------------------------

function selectCandidates(clause, allCandidates, ctx) {
    const manual = ctx.mode === 'manual';
    const text = clause.text;

    const pickNonOverlapping = candidates => {
        candidates.sort((a, b) => a.start - b.start || b.priority - a.priority || (b.end - b.start) - (a.end - a.start));
        const chosen = [];
        let lastEnd = -1;
        for (const candidate of candidates) {
            if (candidate.start < lastEnd) continue;
            chosen.push(candidate);
            lastEnd = candidate.end;
        }
        return chosen;
    };

    if (manual) {
        return pickNonOverlapping([...allCandidates]);
    }

    const conditionalClause = CONDITIONAL_CLAUSE.test(text);
    const habitClause = HABIT_CLAUSE.test(text);
    const eligible = [];
    let hasPlannedSkip = false;

    for (const candidate of allCandidates) {
        if (candidate.dropReason === 'context') continue;
        const prefix = text.slice(0, candidate.start);
        if (clause.isQuestion || conditionalClause || habitClause) continue;
        if (HABIT_GUARD.test(prefix)) continue;
        if (NEGATION_GUARD.test(prefix)) continue;
        if (PAST_GUARD.test(prefix)) continue;
        if (SKIP_TYPES.has(candidate.type) && PLAN_GUARD.test(prefix)) {
            hasPlannedSkip = true;
            continue;
        }
        const rest = text.slice(candidate.end);
        if (/(?:吗|呢|么|多久|几天|多少天|什么时候|是哪天|是几号|有没有|能不能|可不可以)\s*$/.test(rest)) continue;
        if (SKIP_TYPES.has(candidate.type) && PLAN_GUARD.test(prefix)) continue;
        eligible.push(candidate);
    }

    let filtered = eligible;
    if (hasPlannedSkip) {
        // “我打算明天去洗澡”整句是计划，不能只把“明天”丢掉却留下“洗澡”。
        filtered = filtered.filter(candidate => !INFERENCE_TYPES.has(candidate.type));
    }
    if (eligible.some(candidate => candidate.type === 'activityDuration')) {
        // 已经给出明确耗时（“洗了个澡花了一个小时”），就不再为同一分句里的活动重复估算。
        filtered = filtered.filter(candidate => !INFERENCE_TYPES.has(candidate.type));
    }

    // “吃了午饭后”里，“吃了午饭”只是没说完的半个短语，不能让低优先级的吃饭耗时盖住“午饭后”这个时间锚点。
    const strong = eligible.filter(candidate => (SKIP_TYPES.has(candidate.type) || candidate.type === 'activityDuration') && !INFERENCE_TYPES.has(candidate.type));
    if (strong.length) {
        filtered = filtered.filter(candidate => {
            if (!INFERENCE_TYPES.has(candidate.type)) return true;
            return !strong.some(other => candidate.start < other.end && other.start < candidate.end);
        });
    }
    return pickNonOverlapping(filtered);
}

/**
 * 识别一段文本中的时间意图。
 * @param {string} rawText 用户输入 / AI 旁白 / 手动命令
 * @param {{date:string,minute:number}} instant 当前时刻
 * @param {{mode?:'user'|'ai'|'manual', festivalConfig?:object}} [options]
 */
export function parseTimeIntent(rawText, instant, options = {}) {
    const mode = options.mode ?? 'user';
    const festivalConfig = options.festivalConfig ?? DEFAULT_FESTIVAL_CONFIG;
    const from = makeInstant(instant.date, instant.minute);
    const text = normalizeText(rawText);
    if (!from || !text.trim()) {
        return { matched: false, changed: false, actions: [], steps: [], from, to: from, summary: '', totalMinutes: 0, daysElapsed: 0 };
    }

    const ctx = { mode, instant: from, festivalConfig };
    const clauses = splitClauses(text);
    let cursor = from;
    const effectiveActions = [];
    const steps = [];
    let matched = false;

    for (const clause of clauses) {
        if (!clause.text.trim()) continue;
        const candidates = [];
        collectDateCandidates(clause, ctx, candidates);
        collectWeekdayCandidates(clause, ctx, candidates);
        collectDayShiftCandidates(clause, ctx, candidates);
        collectCalendarRelativeCandidates(clause, ctx, candidates);
        collectTodayCandidates(clause, ctx, candidates);
        collectPeriodCandidates(clause, ctx, candidates);
        collectClockCandidates(clause, ctx, candidates);
        collectFestivalCandidates(clause, ctx, candidates);
        collectMealCandidates(clause, ctx, candidates);
        collectDurationCandidates(clause, ctx, candidates);
        collectShortCueCandidates(clause, ctx, candidates);
        collectActivityCandidates(clause, ctx, candidates);

        const chosen = selectCandidates(clause, candidates, ctx);
        if (chosen.length) matched = true;
        for (const candidate of chosen) {
            const next = applyActions(cursor, candidate.actions);
            if (sameInstant(next, cursor)) continue;
            const minutes = minutesBetween(cursor, next);
            const days = daysBetween(parseISODate(cursor.date), parseISODate(next.date));
            steps.push({
                type: candidate.type,
                label: candidate.label,
                from: cursor,
                to: next,
                minutes,
                days,
            });
            effectiveActions.push(...candidate.actions);
            cursor = next;
        }
    }

    const totalMinutes = minutesBetween(from, cursor);
    const summary = steps.map(step => `${step.label}（+${formatDuration(step.minutes)}）`).join(' → ');
    return {
        matched,
        changed: steps.length > 0,
        actions: effectiveActions,
        steps,
        from,
        to: cursor,
        summary,
        totalMinutes,
        daysElapsed: daysBetween(parseISODate(from.date), parseISODate(cursor.date)),
    };
}

/** 给世界书提示词/控制台用：把时刻格式化成一句中文。 */
export function formatInstantChinese(instant) {
    const parsed = parseISODate(instant.date);
    if (!parsed) return '';
    return `${parsed.year}年${parsed.month}月${parsed.day}日 ${WEEKDAYS[(weekdayIndex(parsed))]} ${String(Math.floor(instant.minute / 60)).padStart(2, '0')}:${String(instant.minute % 60).padStart(2, '0')}`;
}
