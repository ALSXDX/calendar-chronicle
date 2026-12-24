/**
 * 时序册 · 酒馆活动日历
 * SillyTavern 1.18+ 前端扩展（纯 ES Modules，无构建步骤）。
 *
 * 核心思路见 README：
 *  - 单人角色卡：每个角色卡在 data.extensions.calendar_chronicle 中保存自己的起点 + 时间流水账；
 *  - 群聊：退回每聊天保存（chat_metadata.calendar_chronicle）；
 *  - 每次读取时重放流水账，并让《时序册》世界书里的实时宏读取当前角色卡的时钟。
 */

import { extension_settings, getContext } from '../../../extensions.js';
import {
    compareInstants,
    formatChineseDate,
    formatDuration,
    formatMinuteOfDay,
    makeInstant,
    minutesBetween,
    parseISODate,
    parseMinuteOfDay,
    periodOfDay,
    sameInstant,
    weekdayName,
} from './src/date-math.js';
import { getLunarInfo } from './src/lunar.js';
import { getFestivalOverview, makeFestivalConfig, parseCustomFestivals } from './src/festivals.js';
import {
    createChronicleState,
    foldLedger,
    getChronicleSnapshot,
    getStartInstant,
    sanitizeChronicleState,
} from './src/time-engine.js';
import { parseTimeIntent } from './src/intent-parser.js';

const MODULE_ID = 'calendar_chronicle';
const PROMPT_KEY = 'calendar_chronicle_prompt';
const EXTENSION_PATH = new URL('.', import.meta.url);
const BOOK_NAME = '时序册';
const PROMPT_MODES = ['worldbook', 'builtin', 'both', 'none'];

let initialized = false;
let queue = Promise.resolve();
let feedback = null;
let customFestivalTimer = null;
let resizeFrame = null;
let dragState = null;
let worldbookReady = false;
let worldbookState = 'unknown';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function localTodayISO() {
    const now = new Date();
    const year = String(now.getFullYear()).padStart(4, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function defaultSettings() {
    return {
        version: 2,
        defaultStartDate: localTodayISO(),
        defaultStartMinute: 8 * 60,
        autoUser: true,
        autoAssistant: false,
        promptMode: 'worldbook',
        autoBindWorldbook: true,
        autoAttachedBooks: [],
        showHud: true,
        showLunar: true,
        hudCollapsed: false,
        festivalSolar: true,
        festivalLunar: true,
        customFestivals: '',
        hudPosition: null,
    };
}

function ensureSettings() {
    const base = defaultSettings();
    let settings = extension_settings[MODULE_ID];
    if (!settings || typeof settings !== 'object') {
        settings = { ...base };
        extension_settings[MODULE_ID] = settings;
        return settings;
    }
    // v1 -> v2：从“每聊天 + 内置提示词”迁移到“每角色卡 + 世界书优先”。
    if (Number(settings.version) < 2) {
        if (!PROMPT_MODES.includes(settings.promptMode)) {
            settings.promptMode = settings.enablePrompt === false ? 'none' : 'worldbook';
        }
        if (typeof settings.autoBindWorldbook !== 'boolean') settings.autoBindWorldbook = true;
        delete settings.enablePrompt;
        settings.version = 2;
    }
    for (const [key, value] of Object.entries(base)) {
        if (settings[key] === undefined) settings[key] = value;
    }
    if (!PROMPT_MODES.includes(settings.promptMode)) settings.promptMode = base.promptMode;
    settings.version = 2;
    if (!parseISODate(settings.defaultStartDate)) settings.defaultStartDate = base.defaultStartDate;
    const minute = Number(settings.defaultStartMinute);
    settings.defaultStartMinute = Number.isFinite(minute) && minute >= 0 && minute < 1440 ? Math.floor(minute) : base.defaultStartMinute;
    for (const key of ['autoUser', 'autoAssistant', 'autoBindWorldbook', 'showHud', 'showLunar', 'hudCollapsed', 'festivalSolar', 'festivalLunar']) {
        if (typeof settings[key] !== 'boolean') settings[key] = Boolean(settings[key] ?? base[key]);
    }
    if (typeof settings.customFestivals !== 'string') settings.customFestivals = '';
    if (!Array.isArray(settings.autoAttachedBooks)) settings.autoAttachedBooks = [];
    settings.autoAttachedBooks = settings.autoAttachedBooks.filter(name => typeof name === 'string');
    if (settings.hudPosition && (!Number.isFinite(Number(settings.hudPosition.left)) || !Number.isFinite(Number(settings.hudPosition.top)))) {
        settings.hudPosition = null;
    }
    return settings;
}

function getActiveChatId(ctx = getContext()) {
    try {
        return ctx.chatId || ctx.getCurrentChatId?.() || null;
    } catch {
        return null;
    }
}

function getFestivalConfig() {
    const settings = ensureSettings();
    return makeFestivalConfig({
        festivalSolar: settings.festivalSolar,
        festivalLunar: settings.festivalLunar,
        customFestivals: settings.customFestivals,
    });
}

function getFallbackInstant() {
    const settings = ensureSettings();
    return makeInstant(settings.defaultStartDate, settings.defaultStartMinute)
        ?? makeInstant('2026-01-01', 8 * 60);
}

function getSoloCharacter(ctx) {
    const id = Number(ctx.characterId);
    if (ctx.groupId || ctx.characterId === undefined || ctx.characterId === null || ctx.characterId === '') return null;
    if (!Number.isInteger(id) || id < 0) return null;
    return ctx.characters?.[id] ?? null;
}

/** 角色卡时钟的存储位置：character.data.extensions.calendar_chronicle。 */
function getCharacterStateSlot(character, create = false) {
    if (!character) return null;
    if (create) {
        if (!character.data || typeof character.data !== 'object') character.data = {};
        if (!character.data.extensions || typeof character.data.extensions !== 'object') character.data.extensions = {};
    }
    return character.data?.extensions ?? null;
}

/** 读取当前角色卡（群聊则当前聊天）的状态；attach=false 时绝不改动任何持久对象。 */
function readState(attach = false) {
    const ctx = getContext();
    if (!getActiveChatId(ctx)) return null;
    const character = getSoloCharacter(ctx);
    let raw = null;
    if (character) {
        raw = getCharacterStateSlot(character)?.[MODULE_ID] ?? null;
        // v1 升级：角色卡上还没有时钟时，先把当前聊天已有的状态接过来。
        if (!raw) raw = ctx.chatMetadata?.[MODULE_ID] ?? null;
    } else {
        raw = ctx.chatMetadata?.[MODULE_ID] ?? null;
    }
    const state = raw ? sanitizeChronicleState(raw, getFallbackInstant()) : createChronicleState(getFallbackInstant());
    if (attach) {
        if (character) {
            const slot = getCharacterStateSlot(character, true);
            if (slot) slot[MODULE_ID] = state;
        } else if (ctx.chatMetadata && typeof ctx.chatMetadata === 'object') {
            ctx.chatMetadata[MODULE_ID] = state;
        }
    }
    return state;
}

async function persist(ctx, state) {
    const character = getSoloCharacter(ctx);
    try {
        if (character) {
            // 写入角色卡 PNG 的 data.extensions 字段，遵循 SillyTavern 的扩展字段接口。
            await ctx.writeExtensionField(ctx.characterId, MODULE_ID, state);
        } else {
            if (!ctx.chatMetadata || typeof ctx.chatMetadata !== 'object') return false;
            ctx.chatMetadata[MODULE_ID] = state;
            await ctx.saveMetadata();
        }
        return true;
    } catch (error) {
        console.error('[时序册] 保存时钟失败', error);
        toast('error', '时序册保存失败，请查看控制台。');
        return false;
    }
}

function enqueue(task) {
    queue = queue.then(task).catch(error => {
        console.error('[时序册]', error);
        toast('error', `时序册出错：${error?.message ?? error}`);
    });
    return queue;
}

function toast(kind, message) {
    console.log(`[时序册] ${message}`);
    const toastr = globalThis.toastr;
    if (!toastr) return;
    const fn = toastr[kind] ?? toastr.info;
    if (typeof fn === 'function') {
        fn.call(toastr, message, '时序册', {
            timeOut: kind === 'error' ? 9000 : 5200,
            extendedTimeOut: 2500,
            progressBar: true,
            closeButton: true,
        });
    }
}

function setFeedback(text, kind = 'info') {
    feedback = text ? { text, kind } : null;
    renderFeedback();
}

function formatNow(snapshot) {
    return `${formatChineseDate(snapshot.instant.date)} ${formatMinuteOfDay(snapshot.instant.minute)} · 第 ${snapshot.dayNumber} 天`;
}

function saveSettings() {
    try {
        getContext().saveSettingsDebounced();
    } catch (error) {
        console.warn('[时序册] 保存设置失败', error);
    }
}

// ---------------------------------------------------------------------------
// 流水账：时间动作 + 消息贡献
// ---------------------------------------------------------------------------

function makeId() {
    try {
        return globalThis.crypto?.randomUUID?.() ?? `entry-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    } catch {
        return `entry-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    }
}

function makeEntry({ label, actions, source = 'auto', role = 'user', messageId = null, fingerprint = null, textHash = null }) {
    return {
        id: makeId(),
        label: String(label || '时间变化').slice(0, 160),
        source,
        role,
        messageId,
        fingerprint,
        textHash,
        createdAt: Date.now(),
        actions,
    };
}

function fnv1a(text) {
    const value = String(text ?? '');
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function roleOf(message) {
    if (!message) return 'system';
    if (message.is_user) return 'user';
    if (message.is_system) return 'system';
    return 'assistant';
}

function fingerprintOf(message, messageId, role) {
    const sendDate = message?.send_date;
    if (typeof sendDate === 'string' || typeof sendDate === 'number') {
        return `${role}|date:${String(sendDate)}`;
    }
    return `${role}|index:${messageId}`;
}

function planLabel(plan) {
    return plan.steps.map(step => step.label).join(' → ').slice(0, 160) || '时间变化';
}

function findAutoEntryIndex(state, messageId, role) {
    return state.ledger.findIndex(entry => entry.source === 'auto' && entry.role === role && entry.messageId === messageId);
}

/**
 * 消息删除或重排后，用指纹（角色 + 发送时间）把自动账目重新对应到当前楼号。
 * 找不到原消息的自动账目会被移除；手动调整不会动。
 */
function reconcileLedger(state, ctx) {
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const claimed = new Set();
    let changed = false;
    for (let index = 0; index < state.ledger.length; index++) {
        const entry = state.ledger[index];
        if (entry.source !== 'auto' || !entry.fingerprint || !['user', 'assistant'].includes(entry.role)) continue;

        let target = null;
        const currentId = entry.messageId;
        if (Number.isInteger(currentId) && chat[currentId] && !claimed.has(currentId)) {
            if (roleOf(chat[currentId]) === entry.role && fingerprintOf(chat[currentId], currentId, entry.role) === entry.fingerprint) {
                target = currentId;
            }
        }
        if (target === null) {
            for (let i = 0; i < chat.length; i++) {
                if (claimed.has(i)) continue;
                if (roleOf(chat[i]) === entry.role && fingerprintOf(chat[i], i, entry.role) === entry.fingerprint) {
                    target = i;
                    break;
                }
            }
        }
        if (target === null) {
            state.ledger.splice(index, 1);
            index--;
            changed = true;
        } else {
            claimed.add(target);
            if (entry.messageId !== target) {
                entry.messageId = target;
                changed = true;
            }
        }
    }
    return changed;
}

function notifyAdvance(plan, snapshot, { recomputed = false } = {}) {
    const prefix = recomputed ? '重新计算时间' : '时间推进';
    setFeedback(`${prefix}：${plan.summary}`, 'success');
    toast('success', `${prefix}：${plan.summary}\n现在：${formatNow(snapshot)}`);
}

function notifyRecalculateBack(beforeSnapshot, afterSnapshot, label) {
    const message = `时间已回退（${label}）\n现在：${formatNow(afterSnapshot)}`;
    setFeedback(`已回退：${label}`, 'info');
    toast('info', message);
    void beforeSnapshot;
}

async function processMessage(messageId, { roleHint = null } = {}) {
    const ctx = getContext();
    if (!getActiveChatId(ctx)) return;
    const id = Number(messageId);
    if (!Number.isInteger(id) || !ctx.chat?.[id]) return;

    const settings = ensureSettings();
    const state = readState(true);
    let ledgerChanged = reconcileLedger(state, ctx);
    const beforeSnapshot = getChronicleSnapshot(state);
    const message = ctx.chat[id];
    const role = roleOf(message);
    if (role === 'system' || (roleHint && role !== roleHint)) {
        if (ledgerChanged) {
            await persist(ctx, state);
            renderAll();
            refreshPrompt();
        }
        return;
    }

    const fingerprint = fingerprintOf(message, id, role);
    const textHash = fnv1a(message.mes);
    const existingIndex = findAutoEntryIndex(state, id, role);
    if (existingIndex >= 0) {
        const existing = state.ledger[existingIndex];
        if (existing.textHash === textHash && existing.fingerprint === fingerprint) {
            if (ledgerChanged) {
                await persist(ctx, state);
                renderAll();
                refreshPrompt();
            }
            return;
        }
    }

    const enabled = role === 'user' ? settings.autoUser : settings.autoAssistant;
    if (!enabled) {
        // 自动识别关闭时不再新增账目；但若旧消息内容已被改/被 swipe，则撤销它之前的贡献。
        if (existingIndex >= 0) {
            state.ledger.splice(existingIndex, 1);
            ledgerChanged = true;
        }
        if (ledgerChanged) {
            await persist(ctx, state);
            const afterSnapshot = getChronicleSnapshot(state);
            if (!sameInstant(beforeSnapshot.instant, afterSnapshot.instant)) {
                notifyRecalculateBack(beforeSnapshot, afterSnapshot, '消息已修改');
            }
            renderAll();
            refreshPrompt();
        }
        return;
    }

    const insertAt = existingIndex >= 0 ? existingIndex : state.ledger.length;
    const startInstant = getStartInstant(state);
    const preInstant = existingIndex >= 0
        ? foldLedger(startInstant, state.ledger.slice(0, existingIndex))
        : beforeSnapshot.instant;

    const plan = parseTimeIntent(message.mes, preInstant, {
        mode: role === 'user' ? 'user' : 'ai',
        festivalConfig: getFestivalConfig(),
    });

    if (existingIndex >= 0) {
        state.ledger.splice(existingIndex, 1);
        ledgerChanged = true;
    }
    if (plan.changed) {
        const entry = makeEntry({
            label: planLabel(plan),
            actions: plan.actions,
            source: 'auto',
            role,
            messageId: id,
            fingerprint,
            textHash,
        });
        state.ledger.splice(insertAt, 0, entry);
        ledgerChanged = true;
    }

    if (!ledgerChanged) return;

    await persist(ctx, state);
    const afterSnapshot = getChronicleSnapshot(state);
    renderAll();
    refreshPrompt();

    if (!sameInstant(beforeSnapshot.instant, afterSnapshot.instant)) {
        if (plan.changed) {
            notifyAdvance(plan, afterSnapshot, { recomputed: existingIndex >= 0 });
        } else if (existingIndex >= 0) {
            notifyRecalculateBack(beforeSnapshot, afterSnapshot, '新内容没有时间线索');
        }
    } else if (plan.changed && existingIndex >= 0) {
        setFeedback(`已更新「${planLabel(plan)}」`, 'info');
        renderFeedback();
    }
}

// ---------------------------------------------------------------------------
// 手动操作
// ---------------------------------------------------------------------------

async function manualJump(rawText) {
    const ctx = getContext();
    if (!getActiveChatId(ctx)) {
        toast('warning', '请先打开一个聊天。');
        return null;
    }
    const text = String(rawText ?? '').trim();
    if (!text) {
        toast('warning', '请输入要推进的时间，例如“午饭后过了一会”或“三天后”。');
        return null;
    }
    const state = readState(true);
    const before = getChronicleSnapshot(state);
    const plan = parseTimeIntent(text, before.instant, { mode: 'manual', festivalConfig: getFestivalConfig() });
    if (!plan.changed) {
        const message = plan.matched
            ? '识别到了时间词，但目标不晚于当前时刻（或没有实际变化）。要回拨请用设置里的“设为该时刻”。'
            : '没有识别到可用的时间描述。可以试试“午饭后过了一会”“两小时后”“三天后”“下周五早上”“到春节”。';
        setFeedback(message, 'warning');
        toast('warning', message);
        return plan;
    }
    if (compareInstants(plan.to, getStartInstant(state)) < 0) {
        const message = '不能早于起始日。若想换起点，请用设置里的“重设为第 1 天”。';
        setFeedback(message, 'warning');
        toast('warning', message);
        return plan;
    }
    state.ledger.push(makeEntry({
        label: planLabel(plan),
        actions: plan.actions,
        source: 'manual',
        role: 'manual',
    }));
    await persist(ctx, state);
    const after = getChronicleSnapshot(state);
    setFeedback(`已推进：${plan.summary}`, 'success');
    toast('success', `时间推进：${plan.summary}\n现在：${formatNow(after)}`);
    renderAll();
    refreshPrompt();
    return plan;
}

async function manualSetInstant(dateValue, timeValue) {
    const settings = ensureSettings();
    void settings;
    const ctx = getContext();
    if (!getActiveChatId(ctx)) {
        toast('warning', '请先打开一个聊天。');
        return;
    }
    const date = parseISODate(dateValue);
    const minute = parseMinuteOfDay(timeValue);
    if (!date || minute == null) {
        toast('warning', '日期或时间无效。');
        return;
    }
    const target = makeInstant(date, minute);
    const state = readState(true);
    const start = getStartInstant(state);
    if (compareInstants(target, start) < 0) {
        toast('warning', '不能早于起始日。若想换起点，请用“重设为第 1 天”。');
        return;
    }
    const before = getChronicleSnapshot(state);
    if (sameInstant(before.instant, target)) {
        setFeedback('时间没有变化。', 'info');
        return;
    }
    const targetText = `${formatChineseDate(target.date)} ${formatMinuteOfDay(target.minute)}`;
    state.ledger.push(makeEntry({
        label: `手动调整至 ${targetText}`,
        actions: [{ type: 'setInstant', date: target.date, minute: target.minute, forwardOnly: false }],
        source: 'manual',
        role: 'manual',
    }));
    await persist(ctx, state);
    const after = getChronicleSnapshot(state);
    setFeedback(`已设为 ${targetText}`, 'success');
    toast('success', `时序册：已设为 ${targetText}（第 ${after.dayNumber} 天）`);
    renderAll();
    refreshPrompt();
}

async function resetCurrentChat(dateValue, timeValue) {
    const ctx = getContext();
    if (!getActiveChatId(ctx)) {
        toast('warning', '请先打开一个聊天。');
        return;
    }
    const date = parseISODate(dateValue);
    const minute = parseMinuteOfDay(timeValue);
    if (!date || minute == null) {
        toast('warning', '日期或时间无效。');
        return;
    }
    const resetTarget = getSoloCharacter(ctx) ? '当前角色卡（包括这张卡的其它聊天）' : '当前聊天';
    if (!globalThis.confirm(`将以所选日期和时刻作为新的第 1 天，并清空${resetTarget}的时序册推进记录。确定吗？`)) return;
    const target = makeInstant(date, minute);
    const state = createChronicleState(target);
    await persist(ctx, state);
    setFeedback(`已重设：${formatChineseDate(target.date)} ${formatMinuteOfDay(target.minute)} 是第 1 天`, 'success');
    toast('success', `时序册：${getSoloCharacter(ctx) ? '当前角色卡' : '当前聊天'}已重设为 ${formatNow(getChronicleSnapshot(state))}`);
    renderAll();
    refreshPrompt();
}

async function undoLast() {
    const ctx = getContext();
    if (!getActiveChatId(ctx)) return;
    const state = readState(true);
    if (!state.ledger.length) {
        setFeedback('没有可以撤销的时间变化。', 'info');
        toast('info', '时序册：没有可以撤销的时间变化。');
        return;
    }
    const entry = state.ledger.pop();
    await persist(ctx, state);
    const after = getChronicleSnapshot(state);
    setFeedback(`已撤销「${entry.label}」`, 'info');
    toast('info', `已撤销「${entry.label}」\n现在：${formatNow(after)}`);
    renderAll();
    refreshPrompt();
}

async function onChatChanged() {
    feedback = null;
    await ensureWorldbookReady();
    renderAll();
    refreshPrompt();
}

async function onMessageDeleted() {
    const ctx = getContext();
    if (!getActiveChatId(ctx)) return;
    const state = readState(true);
    const before = getChronicleSnapshot(state);
    if (!reconcileLedger(state, ctx)) return;
    await persist(ctx, state);
    const after = getChronicleSnapshot(state);
    if (!sameInstant(before.instant, after.instant)) {
        notifyRecalculateBack(before, after, '消息被删除');
    }
    renderAll();
    refreshPrompt();
}

// ---------------------------------------------------------------------------
// 提示词与宏
// ---------------------------------------------------------------------------

const TIME_RULES_TEXT = [
    '【时序册 · 时间推进规则】',
    '1. 时间是连续、合理的流逝：不要因为用户发了一条消息就自动加一天，也不要每轮固定加时。',
    '2. 只有人物行动、等待、行程或明确的时间词确实让时间流逝时才推进；拿不准时保持当前时刻。',
    '3. 短时间用“过了一会儿 / 片刻 / 几分钟”等描写；吃饭、洗澡、聊天、散步等按合理耗时处理，不要动辄跨日。',
    '4. 用户明确说“几天后 / 一个月后 / 半年后 / 到某日 / 到某节日”时，视为故事时间已经跳过，直接按时序册给出的新时刻续写。',
    '5. 不要擅自替用户跳到“第二天 / 几天后 / 一个月后”；不要自行套用现实世界日期、星期或节日。',
    '6. 节日可自然带入氛围，但不必强行解释或让每个角色都庆祝；未到节日不要提前庆祝。',
].join('\n');

function buildPrompt(snapshot) {
    const instant = snapshot.instant;
    const date = formatChineseDate(instant.date);
    const time = formatMinuteOfDay(instant.minute);
    const overview = getFestivalOverview(instant, getFestivalConfig());
    const lunar = getLunarInfo(instant.date);
    const today = overview.today.length ? overview.today.join('、') : '无';
    const next = overview.next ? overview.next.label : '无';
    return [
        '【时序册 · 当前世界时间】',
        `现在是 ${date} ${weekdayName(instant.date)} ${time}（${periodOfDay(instant.minute)}）；这是故事的第 ${snapshot.dayNumber} 天（起始日为第 1 天）。`,
        lunar ? `${lunar.text}。` : '',
        `今日节日：${today}。`,
        `下一个节日：${next}。`,
        TIME_RULES_TEXT,
    ].filter(Boolean).join('\n');
}

function getBookBaseName(avatar) {
    return String(avatar ?? '').replace(/\.[^/.]+$/, '');
}

function isWorldbookActive(wi, ctx) {
    if ((wi.selected_world_info ?? []).includes(BOOK_NAME)) return true;
    if (ctx.chatMetadata?.[wi.METADATA_KEY] === BOOK_NAME) return true;
    if (ctx.powerUserSettings?.persona_description_lorebook === BOOK_NAME) return true;
    const character = getSoloCharacter(ctx);
    if (character?.data?.extensions?.world === BOOK_NAME) return true;
    const charLore = wi.world_info?.charLore ?? [];
    if (character) {
        const fileName = getBookBaseName(character.avatar);
        if ((charLore.find(entry => entry.name === fileName)?.extraBooks ?? []).includes(BOOK_NAME)) return true;
    } else if (ctx.groupId) {
        const group = ctx.groups?.find(item => String(item.id) === String(ctx.groupId));
        for (const avatar of group?.members ?? []) {
            if ((charLore.find(entry => entry.name === getBookBaseName(avatar))?.extraBooks ?? []).includes(BOOK_NAME)) return true;
        }
    }
    return false;
}

/**
 * 让当前角色卡使用《时序册》世界书：
 *  - 已有全局 / 角色主世界书 / 聊天 / 角色附加世界书任一激活即可；
 *  - 否则作为“附加世界书”绑到当前角色卡，不覆盖它原来的主世界书。
 */
async function ensureWorldbookReady() {
    worldbookReady = false;
    worldbookState = 'disabled';
    const settings = ensureSettings();
    const ctx = getContext();
    if (!getActiveChatId(ctx)) return false;
    try {
        const wi = await import('../../../world-info.js');
        if (!Array.isArray(wi.world_names) && typeof wi.updateWorldInfoList === 'function') {
            await wi.updateWorldInfoList();
        }

        // 切到“仅内置”或“都不注入”时，把本扩展先前自动追加的附加世界书撤掉，
        // 避免世界书仍在后台注入、与设置说的模式不一致。用户自己加的主书/全局书/手动附加书不动。
        if (!['worldbook', 'both'].includes(settings.promptMode)) {
            const character = getSoloCharacter(ctx);
            if (character) {
                const fileName = getBookBaseName(character.avatar);
                if (settings.autoAttachedBooks.includes(fileName)) {
                    const current = wi.world_info?.charLore?.find(entry => entry.name === fileName)?.extraBooks ?? [];
                    if (current.includes(BOOK_NAME)) {
                        const remaining = current.filter(name => name !== BOOK_NAME);
                        wi.charSetAuxWorlds?.(fileName, remaining);
                        try {
                            wi.setWorldInfoButtonClass?.(Number(ctx.characterId), Boolean(character.data?.extensions?.world || remaining.length));
                        } catch {
                            // 只是 UI 高亮。
                        }
                    }
                    settings.autoAttachedBooks = settings.autoAttachedBooks.filter(name => name !== fileName);
                    saveSettings();
                }
            }
            if ((wi.world_names ?? []).includes(BOOK_NAME) && isWorldbookActive(wi, ctx)) {
                worldbookState = 'external-active';
            }
            return false;
        }

        if (!(wi.world_names ?? []).includes(BOOK_NAME)) {
            worldbookState = 'missing';
            return false;
        }
        if (isWorldbookActive(wi, ctx)) {
            worldbookReady = true;
            worldbookState = 'active';
            return true;
        }
        if (!settings.autoBindWorldbook) {
            worldbookState = 'not-active';
            return false;
        }
        const character = getSoloCharacter(ctx);
        if (!character?.avatar) {
            worldbookState = 'group-fallback';
            return false;
        }
        const fileName = getBookBaseName(character.avatar);
        const before = wi.world_info?.charLore?.find(entry => entry.name === fileName)?.extraBooks ?? [];
        if (!before.includes(BOOK_NAME)) {
            wi.charUpdateAddAuxWorld(character.avatar, BOOK_NAME);
        }
        const after = wi.world_info?.charLore?.find(entry => entry.name === fileName)?.extraBooks ?? [];
        if (after.includes(BOOK_NAME)) {
            try {
                wi.setWorldInfoButtonClass?.(Number(ctx.characterId), true);
            } catch {
                // 只是 UI 高亮，失败不影响世界书激活。
            }
            if (!settings.autoAttachedBooks.includes(fileName)) settings.autoAttachedBooks.push(fileName);
            saveSettings();
            worldbookReady = true;
            worldbookState = 'attached';
            return true;
        }
        worldbookState = 'attach-failed';
        return false;
    } catch (error) {
        console.warn('[时序册] 检查 / 绑定世界书失败', error);
        worldbookState = 'error';
        return false;
    }
}

function refreshPrompt() {
    try {
        const ctx = getContext();
        const settings = ensureSettings();
        let text = '';
        const useBuiltin = settings.promptMode === 'builtin'
            || settings.promptMode === 'both'
            || (settings.promptMode === 'worldbook' && !worldbookReady);
        if (getActiveChatId(ctx) && useBuiltin) {
            const state = readState(false);
            const snapshot = state ? getChronicleSnapshot(state) : null;
            if (snapshot) text = buildPrompt(snapshot);
        }
        ctx.setExtensionPrompt(PROMPT_KEY, text, 0, 0, false, 0);
    } catch (error) {
        console.warn('[时序册] 更新提示词失败', error);
    }
}

function getSnapshotForMacros() {
    const ctx = getContext();
    if (getActiveChatId(ctx)) {
        const state = readState(false);
        const snapshot = state ? getChronicleSnapshot(state) : null;
        if (snapshot) return snapshot;
    }
    const fallback = createChronicleState(getFallbackInstant());
    return getChronicleSnapshot(fallback);
}

function registerMacros() {
    const ctx = getContext();
    const register = ctx.macros?.register;
    if (typeof register !== 'function') {
        console.warn('[时序册] 当前酒馆没有新版宏系统，世界书实时宏不可用（内置提示词仍可使用）。');
        return;
    }
    const definitions = {
        chronicleNow: ['当前世界日期、星期与时刻', () => {
            const snapshot = getSnapshotForMacros();
            return `${formatChineseDate(snapshot.instant.date)} ${weekdayName(snapshot.instant.date)} ${formatMinuteOfDay(snapshot.instant.minute)}`;
        }],
        chronicleDate: ['当前世界日期（中文）', () => formatChineseDate(getSnapshotForMacros().instant.date)],
        chronicleTime: ['当前世界时刻（24 小时制 HH:mm）', () => formatMinuteOfDay(getSnapshotForMacros().instant.minute)],
        chronicleWeekday: ['当前世界星期', () => weekdayName(getSnapshotForMacros().instant.date)],
        chronicleDay: ['故事第几天（纯数字）', () => String(getSnapshotForMacros().dayNumber)],
        chronicleDayLabel: ['故事第几天（含“第/天”）', () => `第 ${getSnapshotForMacros().dayNumber} 天`],
        chronicleLunar: ['当前世界农历日期（1900–2100 支持）', () => {
            const snapshot = getSnapshotForMacros();
            return getLunarInfo(snapshot.instant.date)?.text ?? '农历资料超出范围';
        }],
        chronicleTodayFestival: ['今天的世界节日，没有则为“无”', () => {
            const snapshot = getSnapshotForMacros();
            const overview = getFestivalOverview(snapshot.instant, getFestivalConfig());
            return overview.today.length ? overview.today.join('、') : '无';
        }],
        chronicleNextFestival: ['下一个世界节日与倒计时，没有则为“无”', () => {
            const snapshot = getSnapshotForMacros();
            const overview = getFestivalOverview(snapshot.instant, getFestivalConfig());
            return overview.next ? overview.next.label : '无';
        }],
        chronicleRules: ['时序册给叙事者的时间推进规则', () => TIME_RULES_TEXT],
    };
    for (const [name, [description, handler]] of Object.entries(definitions)) {
        try {
            register(name, { description, returns: description, handler });
        } catch (error) {
            console.warn(`[时序册] 注册宏 ${name} 失败`, error);
        }
    }
}

// ---------------------------------------------------------------------------
// 设置界面
// ---------------------------------------------------------------------------

function byId(id) {
    return document.getElementById(id);
}

async function addSettingsPanel() {
    if (byId('chronicle-settings')) return;
    const target = byId('extensions_settings2') ?? byId('extensions_settings');
    if (!target) {
        console.warn('[时序册] 找不到酒馆扩展设置容器。');
        return;
    }
    try {
        const response = await fetch(new URL('./settings.html', EXTENSION_PATH));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        target.insertAdjacentHTML('beforeend', await response.text());
        bindSettingsPanel();
    } catch (error) {
        console.error('[时序册] 加载设置面板失败', error);
    }
}

function bindSettingsPanel() {
    const settings = ensureSettings();

    const defaultDate = byId('chronicle-default-date');
    const defaultTime = byId('chronicle-default-time');
    defaultDate.value = settings.defaultStartDate;
    defaultTime.value = formatMinuteOfDay(settings.defaultStartMinute);
    defaultDate.addEventListener('change', () => {
        if (!parseISODate(defaultDate.value)) {
            defaultDate.value = settings.defaultStartDate;
            return;
        }
        settings.defaultStartDate = defaultDate.value;
        saveSettings();
        renderAll();
    });
    defaultTime.addEventListener('change', () => {
        const minute = parseMinuteOfDay(defaultTime.value);
        if (minute == null) {
            defaultTime.value = formatMinuteOfDay(settings.defaultStartMinute);
            return;
        }
        settings.defaultStartMinute = minute;
        saveSettings();
        renderAll();
    });

    const checkboxBindings = {
        'chronicle-auto-user': 'autoUser',
        'chronicle-auto-assistant': 'autoAssistant',
        'chronicle-auto-bind-worldbook': 'autoBindWorldbook',
        'chronicle-show-hud': 'showHud',
        'chronicle-show-lunar': 'showLunar',
        'chronicle-festival-solar': 'festivalSolar',
        'chronicle-festival-lunar': 'festivalLunar',
    };
    for (const [id, key] of Object.entries(checkboxBindings)) {
        const input = byId(id);
        input.checked = Boolean(settings[key]);
        input.addEventListener('change', () => {
            settings[key] = input.checked;
            saveSettings();
            if (key === 'autoBindWorldbook') {
                enqueue(async () => {
                    await ensureWorldbookReady();
                    renderAll();
                    refreshPrompt();
                });
            } else if (key === 'festivalSolar' || key === 'festivalLunar') {
                refreshPrompt();
                renderAll();
            } else {
                renderAll();
            }
        });
    }

    const promptMode = byId('chronicle-prompt-mode');
    if (promptMode) {
        promptMode.value = settings.promptMode;
        promptMode.addEventListener('change', () => {
            settings.promptMode = PROMPT_MODES.includes(promptMode.value) ? promptMode.value : 'worldbook';
            saveSettings();
            enqueue(async () => {
                await ensureWorldbookReady();
                renderAll();
                refreshPrompt();
            });
        });
    }

    const custom = byId('chronicle-custom-festivals');
    custom.value = settings.customFestivals;
    const updateCustomFestivals = () => {
        settings.customFestivals = custom.value;
        saveSettings();
        refreshPrompt();
        renderAll();
    };
    custom.addEventListener('input', () => {
        clearTimeout(customFestivalTimer);
        customFestivalTimer = setTimeout(updateCustomFestivals, 350);
    });
    custom.addEventListener('change', () => {
        clearTimeout(customFestivalTimer);
        updateCustomFestivals();
    });

    byId('chronicle-apply-datetime').addEventListener('click', () => {
        enqueue(() => manualSetInstant(byId('chronicle-current-date').value, byId('chronicle-current-time').value));
    });
    byId('chronicle-reset-chat').addEventListener('click', () => {
        enqueue(() => resetCurrentChat(byId('chronicle-current-date').value, byId('chronicle-current-time').value));
    });
    byId('chronicle-reset-position').addEventListener('click', () => {
        settings.hudPosition = null;
        saveSettings();
        applyHudPosition(true);
    });
    validateCustomFestivals();
}

function validateCustomFestivals() {
    const settings = ensureSettings();
    const errors = parseCustomFestivals(settings.customFestivals).errors;
    const element = byId('chronicle-custom-errors');
    if (!element) return;
    element.textContent = errors.length ? errors.join('；') : '';
    element.classList.toggle('is-visible', errors.length > 0);
}

function renderSettingsDynamic() {
    const ctx = getContext();
    const settings = ensureSettings();
    const active = Boolean(getActiveChatId(ctx));
    const snapshot = active ? (() => {
        const state = readState(false);
        return state ? getChronicleSnapshot(state) : null;
    })() : null;
    const dateInput = byId('chronicle-current-date');
    const timeInput = byId('chronicle-current-time');
    const summary = byId('chronicle-current-summary');
    const applyButton = byId('chronicle-apply-datetime');
    const resetButton = byId('chronicle-reset-chat');
    if (!dateInput || !timeInput || !summary) return;

    dateInput.disabled = !snapshot;
    timeInput.disabled = !snapshot;
    if (applyButton) applyButton.disabled = !snapshot;
    if (resetButton) resetButton.disabled = !snapshot;

    if (!snapshot) {
        summary.textContent = '尚未打开聊天';
        return;
    }
    if (document.activeElement !== dateInput) dateInput.value = snapshot.instant.date;
    if (document.activeElement !== timeInput) timeInput.value = formatMinuteOfDay(snapshot.instant.minute);
    const character = getSoloCharacter(ctx);
    const overview = getFestivalOverview(snapshot.instant, getFestivalConfig());
    const festival = overview.today.length ? ` · 今日 ${overview.today.join('、')}` : '';
    const scope = character ? `角色卡「${character.name ?? getBookBaseName(character.avatar)}」独立时钟` : '本聊天独立时钟（群聊）';
    summary.textContent = `${scope} · 第 ${snapshot.dayNumber} 天 · 起点 ${formatChineseDate(snapshot.start.date)} ${formatMinuteOfDay(snapshot.start.minute)} · 已记录 ${snapshot.ledgerCount} 次变化${festival}`;
    const worldbookStatus = byId('chronicle-worldbook-status');
    if (worldbookStatus) {
        if (settings.promptMode === 'none') {
            worldbookStatus.textContent = worldbookState === 'external-active'
                ? '当前注入：内置提示词已关闭；但《时序册》仍由你手动 / 全局 / 主世界书激活，AI 仍会收到它。'
                : '当前注入：已关闭。AI 不会收到时钟信息，只有悬浮窗显示时间。';
        } else if (settings.promptMode === 'builtin') {
            worldbookStatus.textContent = worldbookState === 'external-active'
                ? '当前注入：内置提示词 + 你手动 / 全局 / 主世界书激活的《时序册》（本扩展自动附加的那一份已撤销）。'
                : '当前注入：仅内置提示词。本扩展自动附加的《时序册》已撤销。';
        } else if (settings.promptMode === 'both') {
            worldbookStatus.textContent = worldbookReady
                ? '当前注入：世界书《时序册》已激活 + 内置提示词。'
                : '当前注入：世界书尚未在当前角色卡激活，目前只有内置提示词。';
        } else if (worldbookReady) {
            worldbookStatus.textContent = worldbookState === 'attached'
                ? '当前注入：世界书《时序册》已自动附加到当前角色卡，内置提示词关闭。'
                : '当前注入：世界书《时序册》已在当前角色卡激活，内置提示词关闭。';
        } else {
            const reason = worldbookState === 'missing'
                ? '世界书文件《时序册》不存在'
                : worldbookState === 'group-fallback'
                    ? '群聊未自动附加世界书'
                    : worldbookState === 'not-active'
                        ? '世界书未激活且已关闭自动附加'
                        : '世界书尚未激活';
            worldbookStatus.textContent = `当前注入：${reason}，已自动退回内置提示词。`;
        }
    }
    validateCustomFestivals();
    void settings;
}

// ---------------------------------------------------------------------------
// 悬浮日历
// ---------------------------------------------------------------------------

const HUD_HTML = `
<div id="chronicle-hud" class="chronicle-hud" role="region" aria-label="时序册悬浮日历">
    <div class="chronicle-hud__header" id="chronicle-drag-handle" title="按住拖动；双击恢复默认位置">
        <div class="chronicle-hud__brandline">
            <i class="fa-solid fa-calendar-days" aria-hidden="true"></i>
            <span class="chronicle-hud__brand">时序册</span>
            <span class="chronicle-hud__day" id="chronicle-hud-day">第 1 天</span>
        </div>
        <button type="button" id="chronicle-toggle-collapse" class="chronicle-icon-button" title="折叠 / 展开" aria-label="折叠或展开时序册" aria-expanded="true">
            <i class="fa-solid fa-chevron-up" aria-hidden="true"></i>
        </button>
    </div>
    <div class="chronicle-hud__summary">
        <div class="chronicle-hud__date" id="chronicle-hud-date">尚未打开聊天</div>
        <div class="chronicle-hud__timewrap">
            <span class="chronicle-hud__time" id="chronicle-hud-time">--:--</span>
            <span class="chronicle-hud__period" id="chronicle-hud-period"></span>
        </div>
    </div>
    <div class="chronicle-hud__body">
        <div class="chronicle-hud__lunar" id="chronicle-hud-lunar"></div>
        <div class="chronicle-hud__festival" id="chronicle-hud-festival"></div>
        <div class="chronicle-hud__next" id="chronicle-hud-next"></div>
        <div class="chronicle-hud__scope" id="chronicle-hud-scope"></div>
        <div class="chronicle-hud__last" id="chronicle-hud-last"></div>
        <div class="chronicle-hud__manual">
            <input type="text" id="chronicle-command-input" class="text_pole chronicle-command" autocomplete="off" spellcheck="false" placeholder="午饭后过了一会 / 三天后 / 到春节" aria-label="时间推进描述">
            <button type="button" id="chronicle-run-command" class="menu_button chronicle-run-button" title="解析并以手动模式推进时间">推进</button>
        </div>
        <div id="chronicle-hud-feedback" class="chronicle-hud__feedback" aria-live="polite"></div>
        <div class="chronicle-hud__footer">
            <button type="button" id="chronicle-undo" class="menu_button chronicle-mini-button" title="撤销上一次时间变化"><i class="fa-solid fa-rotate-left" aria-hidden="true"></i> 撤销</button>
            <button type="button" id="chronicle-open-settings" class="menu_button chronicle-mini-button" title="打开时序册设置"><i class="fa-solid fa-sliders" aria-hidden="true"></i> 设置</button>
        </div>
    </div>
</div>`;

function addHud() {
    if (byId('chronicle-hud')) return;
    document.body.insertAdjacentHTML('beforeend', HUD_HTML);
    bindHud();
    applyHudPosition();
}

function bindHud() {
    const hud = byId('chronicle-hud');
    const handle = byId('chronicle-drag-handle');
    const collapse = byId('chronicle-toggle-collapse');
    const input = byId('chronicle-command-input');

    collapse.addEventListener('click', event => {
        event.stopPropagation();
        const settings = ensureSettings();
        settings.hudCollapsed = !settings.hudCollapsed;
        saveSettings();
        renderHud();
    });
    collapse.addEventListener('pointerdown', event => event.stopPropagation());

    const runCommand = () => {
        const text = input.value.trim();
        if (!text) return;
        enqueue(async () => {
            const result = await manualJump(text);
            if (result?.changed) input.value = '';
        });
    };
    byId('chronicle-run-command').addEventListener('click', runCommand);
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            runCommand();
        }
    });
    byId('chronicle-undo').addEventListener('click', () => enqueue(undoLast));
    byId('chronicle-open-settings').addEventListener('click', openSettingsPanel);

    handle.addEventListener('pointerdown', event => {
        if (event.button !== 0 || event.target.closest('button')) return;
        const rect = hud.getBoundingClientRect();
        dragState = {
            pointerId: event.pointerId,
            offsetX: event.clientX - rect.left,
            offsetY: event.clientY - rect.top,
            left: rect.left,
            top: rect.top,
        };
        try {
            handle.setPointerCapture(event.pointerId);
        } catch {
            // 某些浏览器在自动化环境里不支持 pointer capture；document 级监听仍可拖动。
        }
        hud.classList.add('is-dragging');
        event.preventDefault();
    });
    handle.addEventListener('pointermove', event => {
        if (!dragState || event.pointerId !== dragState.pointerId) return;
        const left = event.clientX - dragState.offsetX;
        const top = event.clientY - dragState.offsetY;
        placeHud(left, top);
    });
    const endDrag = event => {
        if (!dragState) return;
        if (event && event.pointerId !== dragState.pointerId) return;
        dragState = null;
        hud.classList.remove('is-dragging');
        const rect = hud.getBoundingClientRect();
        const settings = ensureSettings();
        settings.hudPosition = { left: Math.round(rect.left), top: Math.round(rect.top) };
        saveSettings();
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
    handle.addEventListener('dblclick', event => {
        if (event.target.closest('button')) return;
        const settings = ensureSettings();
        settings.hudPosition = null;
        saveSettings();
        applyHudPosition(true);
    });

    window.addEventListener('resize', () => {
        if (resizeFrame) cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = null;
            applyHudPosition();
        });
    });
}

function openSettingsPanel() {
    const drawer = byId('rm_extensions_block');
    if (drawer && !drawer.classList.contains('openDrawer')) {
        document.querySelector('#extensions-settings-button .drawer-icon')?.click();
    }
    const panel = byId('chronicle-settings');
    if (!panel) return;
    setTimeout(() => {
        panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        panel.classList.add('chronicle-settings--flash');
        setTimeout(() => panel.classList.remove('chronicle-settings--flash'), 1400);
    }, 180);
}

function placeHud(left, top) {
    const hud = byId('chronicle-hud');
    if (!hud) return;
    const width = hud.offsetWidth || 266;
    const height = hud.offsetHeight || 120;
    const maxLeft = Math.max(4, window.innerWidth - width - 4);
    const maxTop = Math.max(4, window.innerHeight - Math.min(height, 120) - 4);
    const safeLeft = Math.min(Math.max(4, left), maxLeft);
    const safeTop = Math.min(Math.max(4, top), maxTop);
    hud.style.left = `${Math.round(safeLeft)}px`;
    hud.style.top = `${Math.round(safeTop)}px`;
    hud.style.right = 'auto';
}

function applyHudPosition(reset = false) {
    const hud = byId('chronicle-hud');
    if (!hud) return;
    const settings = ensureSettings();
    if (reset || !settings.hudPosition) {
        hud.style.left = '';
        hud.style.top = '';
        hud.style.right = '';
        return;
    }
    placeHud(Number(settings.hudPosition.left), Number(settings.hudPosition.top));
}

function renderHud() {
    const hud = byId('chronicle-hud');
    if (!hud) return;
    const settings = ensureSettings();
    hud.classList.toggle('chronicle-hud--hidden', !settings.showHud);
    hud.classList.toggle('is-collapsed', Boolean(settings.hudCollapsed));
    const collapse = byId('chronicle-toggle-collapse');
    if (collapse) collapse.setAttribute('aria-expanded', String(!settings.hudCollapsed));

    const ctx = getContext();
    const active = Boolean(getActiveChatId(ctx));
    const snapshot = active ? (() => {
        const state = readState(false);
        return state ? getChronicleSnapshot(state) : null;
    })() : null;
    const set = (id, text) => {
        const element = byId(id);
        if (element) element.textContent = text;
    };

    if (!snapshot) {
        set('chronicle-hud-day', '等待聊天');
        set('chronicle-hud-date', '尚未打开聊天');
        set('chronicle-hud-time', '--:--');
        set('chronicle-hud-period', '');
        set('chronicle-hud-lunar', '');
        set('chronicle-hud-festival', '');
        set('chronicle-hud-next', '');
        set('chronicle-hud-scope', '');
        set('chronicle-hud-last', '');
        hud.dataset.scope = '';
        byId('chronicle-undo').disabled = true;
        byId('chronicle-run-command').disabled = true;
        byId('chronicle-command-input').disabled = true;
        renderFeedback();
        return;
    }

    const instant = snapshot.instant;
    const overview = getFestivalOverview(instant, getFestivalConfig());
    const lunar = getLunarInfo(instant.date);
    set('chronicle-hud-day', `第 ${snapshot.dayNumber} 天`);
    set('chronicle-hud-date', `${formatChineseDate(instant.date)} ${weekdayName(instant.date)}`);
    set('chronicle-hud-time', formatMinuteOfDay(instant.minute));
    set('chronicle-hud-period', periodOfDay(instant.minute));
    set('chronicle-hud-lunar', settings.showLunar && lunar ? lunar.text : '');
    set('chronicle-hud-festival', overview.today.length ? `今日节日：${overview.today.join('、')}` : '今日无节日');
    byId('chronicle-hud-festival').classList.toggle('is-festival', overview.today.length > 0);
    set('chronicle-hud-next', overview.next ? `下一个：${overview.next.label}` : '');
    const character = getSoloCharacter(ctx);
    const scopeText = character
        ? `角色卡独立时钟 · ${character.name ?? getBookBaseName(character.avatar)}`
        : '本聊天独立时钟 · 群聊';
    set('chronicle-hud-scope', scopeText);
    hud.dataset.scope = character ? 'character' : 'chat';
    hud.title = scopeText;
    set('chronicle-hud-last', snapshot.lastEntry ? `最近：${snapshot.lastEntry.label}` : '尚未发生时间推进');
    byId('chronicle-undo').disabled = snapshot.lastEntry === null;
    byId('chronicle-run-command').disabled = false;
    byId('chronicle-command-input').disabled = false;
    renderFeedback();
}

function renderFeedback() {
    const element = byId('chronicle-hud-feedback');
    if (!element) return;
    element.textContent = feedback?.text ?? '';
    element.dataset.kind = feedback?.kind ?? '';
    const last = byId('chronicle-hud-last');
    if (last) last.classList.toggle('has-feedback', Boolean(feedback));
}

function renderAll() {
    renderHud();
    renderSettingsDynamic();
    refreshPrompt();
}

// ---------------------------------------------------------------------------
// 事件绑定与启动
// ---------------------------------------------------------------------------

function bindEvents() {
    const ctx = getContext();
    const events = ctx.eventSource;
    const types = ctx.eventTypes ?? ctx.event_types;

    events.on(types.CHAT_CHANGED, () => enqueue(onChatChanged));
    events.on(types.MESSAGE_SENT, messageId => enqueue(() => processMessage(messageId, { roleHint: 'user' })));
    events.on(types.MESSAGE_RECEIVED, (messageId, type) => {
        if (type === 'first_message') return;
        return enqueue(() => processMessage(messageId, { roleHint: 'assistant' }));
    });
    events.on(types.MESSAGE_SWIPED, messageId => enqueue(() => processMessage(messageId)));
    events.on(types.MESSAGE_EDITED, messageId => enqueue(() => processMessage(messageId)));
    events.on(types.MESSAGE_DELETED, () => enqueue(onMessageDeleted));
    for (const key of ['GENERATION_STARTED', 'GENERATION_AFTER_COMMANDS', 'GENERATION_ENDED']) {
        if (types[key]) events.on(types[key], () => refreshPrompt());
    }
    if (types.APP_READY) events.on(types.APP_READY, () => enqueue(onChatChanged));
}

async function init() {
    if (initialized) return;
    initialized = true;
    ensureSettings();
    try {
        await addSettingsPanel();
        addHud();
        registerMacros();
        bindEvents();
        await ensureWorldbookReady();
        renderAll();
        refreshPrompt();
        saveSettings();
        console.log('[时序册] 已加载。输入“午饭后，过了一会”或“三天后”试试。');
    } catch (error) {
        initialized = false;
        console.error('[时序册] 初始化失败', error);
    }
}

void init();
