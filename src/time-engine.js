/**
 * 时序册：把“时间变化”表示成可重放的动作流水账。
 * 当前时刻 = 起点 + 依次应用 ledger 里的所有动作。
 * 这样撤销、改字、重 roll、删楼都可以从账本重新算出正确时刻。
 */

import {
    addMinutesToInstant,
    addMonthsToInstant,
    compareInstants,
    daysBetween,
    formatISODate,
    makeInstant,
    minutesBetween,
    normalizeInstant,
    parseISODate,
    sameInstant,
} from './date-math.js';

export const STATE_VERSION = 1;

export function createChronicleState(startInstant) {
    return {
        version: STATE_VERSION,
        startDate: startInstant.date,
        startMinute: startInstant.minute,
        ledger: [],
    };
}

export function getStartInstant(state) {
    return normalizeInstant({ date: state.startDate, minute: state.startMinute });
}

/** 对单个时刻应用一条动作；非法或越界时原样返回。 */
export function applyAction(instant, action) {
    if (!instant || !action || typeof action !== 'object') return instant;
    switch (action.type) {
        case 'addMinutes': {
            const minutes = Math.trunc(Number(action.minutes));
            if (!Number.isFinite(minutes) || minutes === 0) return instant;
            return addMinutesToInstant(instant, minutes) ?? instant;
        }
        case 'addMonths': {
            const months = Math.trunc(Number(action.months));
            if (!Number.isFinite(months) || months === 0) return instant;
            return addMonthsToInstant(instant, months) ?? instant;
        }
        case 'setClockExact': {
            const minute = Math.trunc(Number(action.minute));
            if (!Number.isFinite(minute) || minute < 0 || minute >= 1440) return instant;
            if (instant.minute === minute) return instant;
            return { date: instant.date, minute };
        }
        case 'setClockForward': {
            const target = Math.trunc(Number(action.minute));
            if (!Number.isFinite(target) || target < 0 || target >= 1440) return instant;
            const current = instant.minute;
            if (action.minCurrentMinute != null && current < Number(action.minCurrentMinute)) return instant;
            let delta = target - current;
            if (delta === 0) return instant;
            if (delta < 0 && action.wrapIfCurrentAtOrAfter != null && current >= Number(action.wrapIfCurrentAtOrAfter)) {
                delta += 1440;
            }
            if (delta <= 0) return instant;
            return addMinutesToInstant(instant, delta) ?? instant;
        }
        case 'setInstant': {
            const target = normalizeInstant({ date: action.date, minute: action.minute ?? 0 });
            if (!target) return instant;
            if (action.forwardOnly !== false && compareInstants(target, instant) <= 0) return instant;
            return sameInstant(target, instant) ? instant : target;
        }
        default:
            return instant;
    }
}

export function applyActions(instant, actions) {
    let cursor = instant;
    if (!Array.isArray(actions)) return cursor;
    for (const action of actions) {
        cursor = applyAction(cursor, action);
    }
    return cursor;
}

export function foldLedger(startInstant, ledger) {
    let cursor = startInstant;
    if (!Array.isArray(ledger)) return cursor;
    for (const entry of ledger) {
        if (!entry || !Array.isArray(entry.actions)) continue;
        cursor = applyActions(cursor, entry.actions);
    }
    return cursor;
}

export function getCurrentInstant(state) {
    const start = getStartInstant(state);
    if (!start) return null;
    return foldLedger(start, state.ledger);
}

/**
 * 清理从聊天 metadata 读出的状态，避免旧版本或手改 JSON 把界面弄坏。
 * 无法恢复时用 fallback 起点重建。
 */
export function sanitizeChronicleState(raw, fallbackInstant) {
    if (!raw || typeof raw !== 'object') return createChronicleState(fallbackInstant);
    const start = normalizeInstant({ date: raw.startDate, minute: raw.startMinute });
    if (!start) return createChronicleState(fallbackInstant);
    const ledger = [];
    if (Array.isArray(raw.ledger)) {
        for (const entry of raw.ledger) {
            if (!entry || typeof entry !== 'object' || !Array.isArray(entry.actions)) continue;
            const actions = entry.actions.filter(action => action && typeof action === 'object' && typeof action.type === 'string');
            if (!actions.length) continue;
            ledger.push({
                id: String(entry.id ?? `legacy-${ledger.length}`),
                label: String(entry.label ?? '时间变化').slice(0, 160),
                source: ['auto', 'manual', 'system'].includes(entry.source) ? entry.source : 'manual',
                role: ['user', 'assistant', 'manual', 'system'].includes(entry.role) ? entry.role : 'manual',
                messageId: Number.isInteger(entry.messageId) ? entry.messageId : null,
                fingerprint: typeof entry.fingerprint === 'string' ? entry.fingerprint : null,
                textHash: typeof entry.textHash === 'string' ? entry.textHash : null,
                createdAt: Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : Date.now(),
                actions,
            });
        }
    }
    return {
        version: STATE_VERSION,
        startDate: formatISODate(start.date ? parseISODate(start.date) : parseISODate(fallbackInstant.date)),
        startMinute: start.minute,
        ledger,
    };
}

/** 给界面 / 宏用的只读快照。 */
export function getChronicleSnapshot(state) {
    const start = getStartInstant(state);
    if (!start) return null;
    const instant = foldLedger(start, state.ledger);
    const rawDayNumber = daysBetween(parseISODate(start.date), parseISODate(instant.date)) + 1;
    return {
        start,
        instant,
        dayNumber: Math.max(1, rawDayNumber),
        elapsedDays: Math.max(0, rawDayNumber - 1),
        ledgerCount: state.ledger.length,
        lastEntry: state.ledger.length ? state.ledger[state.ledger.length - 1] : null,
    };
}

export function describeChange(from, to) {
    const delta = minutesBetween(from, to);
    return {
        minutes: delta,
        days: daysBetween(parseISODate(from.date), parseISODate(to.date)),
        changed: !sameInstant(from, to),
    };
}

export { makeInstant };
