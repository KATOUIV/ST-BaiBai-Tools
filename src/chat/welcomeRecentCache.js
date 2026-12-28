import { event_types, eventSource } from '@sillytavern/script';
import { groups } from '@sillytavern/scripts/group-chats';
import {
    RECENT_CHATS_CACHE_EVENT_KEY,
    RECENT_CHATS_CACHE_FETCH_KEY,
    RECENT_CHATS_CACHE_KEY,
    RECENT_CHATS_MAX_STORED_EXTRA,
    RECENT_CHATS_PATH,
} from './constants.js';
import { LOG_PREFIX, extensionState, settings } from './state.js';

const BYTE_UNITS = [
    { unit: 'TB', value: 1099511627776 },
    { unit: 'GB', value: 1073741824 },
    { unit: 'MB', value: 1048576 },
    { unit: 'KB', value: 1024 },
];
const UTF8_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function createEmptyRecentChatsCache() {
    return {
        initialized: false,
        withMetadata: false,
        knownLimit: 0,
        hasAllChats: false,
        items: new Map(),
        orderSeq: 0,
        mutationEpoch: 0,
        stats: {
            hits: 0,
            misses: 0,
            updates: 0,
            invalidations: 0,
        },
    };
}

function getRecentChatsCacheState() {
    let cache = extensionState[RECENT_CHATS_CACHE_KEY];
    if (!cache || !(cache.items instanceof Map)) {
        cache = createEmptyRecentChatsCache();
        extensionState[RECENT_CHATS_CACHE_KEY] = cache;
    }
    return cache;
}

function invalidateRecentChatsCache(reason = 'unknown') {
    const cache = getRecentChatsCacheState();
    cache.initialized = false;
    cache.withMetadata = false;
    cache.knownLimit = 0;
    cache.hasAllChats = false;
    cache.items.clear();
    cache.mutationEpoch += 1;
    cache.stats.invalidations += 1;
    console.debug(`${LOG_PREFIX} Recent chats cache invalidated (${reason})`);
}

function isWelcomeRecentChatCacheEnabled() {
    return settings.welcomeRecentChatCacheEnabled !== false;
}

function normalizeJsonlFileName(fileName) {
    const raw = String(fileName ?? '').trim();
    if (!raw) {
        return '';
    }
    return raw.endsWith('.jsonl') ? raw : `${raw}.jsonl`;
}

function stripJsonlExtension(fileName) {
    const normalized = normalizeJsonlFileName(fileName);
    return normalized ? normalized.slice(0, -6) : '';
}

function buildRecentChatKey({ avatar = '', group = '', file_name = '' } = {}) {
    const normalizedFileName = normalizeJsonlFileName(file_name);
    if (!normalizedFileName) {
        return '';
    }
    const normalizedGroup = String(group || '').trim();
    const normalizedAvatar = String(avatar || '').trim();
    if (normalizedGroup) {
        return `group:${normalizedGroup}:${normalizedFileName}`;
    }
    if (normalizedAvatar) {
        return `char:${normalizedAvatar}:${normalizedFileName}`;
    }
    return '';
}

function formatBytesLikeServer(numBytes) {
    const abs = Math.max(0, Math.round(Number(numBytes) || 0));
    for (const { unit, value } of BYTE_UNITS) {
        if (abs >= value) {
            const formatted = (abs / value).toFixed(2).replace(/(?:\.0+|(\.\d+?)0+)$/, '$1');
            return `${formatted}${unit}`;
        }
    }
    return `${abs}B`;
}

function estimateJsonlByteLength(chatArray) {
    if (!Array.isArray(chatArray) || chatArray.length === 0) {
        return 0;
    }
    try {
        const jsonl = chatArray.map(entry => JSON.stringify(entry)).join('\n');
        return UTF8_ENCODER ? UTF8_ENCODER.encode(jsonl).byteLength : jsonl.length;
    } catch {
        return 0;
    }
}

function parseTimestampMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
            return 0;
        }
        if (/^\d+$/.test(trimmed)) {
            const numeric = Number(trimmed);
            return Number.isFinite(numeric) ? numeric : 0;
        }
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
        if (typeof moment === 'function') {
            const m = moment(trimmed);
            if (m?.isValid?.()) {
                return m.valueOf();
            }
        }
    }
    return 0;
}

function normalizeRecentChatItem(rawItem, orderIndex = 0) {
    if (!rawItem || typeof rawItem !== 'object') {
        return null;
    }
    const fileName = normalizeJsonlFileName(rawItem.file_name || rawItem.file_id);
    if (!fileName) {
        return null;
    }
    const group = rawItem.group ? String(rawItem.group) : '';
    const avatar = !group && rawItem.avatar ? String(rawItem.avatar) : '';
    const key = buildRecentChatKey({ avatar, group, file_name: fileName });
    if (!key) {
        return null;
    }

    const item = {
        file_id: stripJsonlExtension(fileName),
        file_name: fileName,
        file_size: typeof rawItem.file_size === 'string' ? rawItem.file_size : '0B',
        chat_items: Number.isFinite(Number(rawItem.chat_items)) ? Number(rawItem.chat_items) : 0,
        mes: typeof rawItem.mes === 'string' ? rawItem.mes : '[The chat is empty]',
        last_mes: rawItem.last_mes ?? Date.now(),
    };

    if (typeof rawItem.is_empty === 'boolean') {
        item.is_empty = rawItem.is_empty;
    }
    if (typeof rawItem.match === 'boolean') {
        item.match = rawItem.match;
    }
    if (group) {
        item.group = group;
    } else if (avatar) {
        item.avatar = avatar;
    }
    if (rawItem.chat_metadata && typeof rawItem.chat_metadata === 'object') {
        item.chat_metadata = rawItem.chat_metadata;
    }

    const parsedMs = parseTimestampMs(item.last_mes);
    return {
        key,
        item,
        sortMs: parsedMs,
        rank: orderIndex,
        updatedLocally: false,
    };
}

function cloneRecentChatItem(item) {
    const copy = { ...item };
    if (item.chat_metadata && typeof item.chat_metadata === 'object') {
        try {
            copy.chat_metadata = structuredClone(item.chat_metadata);
        } catch {
            copy.chat_metadata = { ...item.chat_metadata };
        }
    }
    return copy;
}

function normalizeRequestedMax(rawMax) {
    if (rawMax === undefined || rawMax === null) {
        return Number.MAX_SAFE_INTEGER;
    }
    const parsed = parseInt(rawMax, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.MAX_SAFE_INTEGER;
}

function normalizePinnedKeySet(pinnedList) {
    const keys = new Set();
    if (!Array.isArray(pinnedList)) {
        return keys;
    }
    for (const pinned of pinnedList) {
        if (!pinned || typeof pinned !== 'object') {
            continue;
        }
        const key = buildRecentChatKey({
            avatar: pinned.avatar,
            group: pinned.group,
            file_name: pinned.file_name,
        });
        if (key) {
            keys.add(key);
        }
    }
    return keys;
}

function seedRecentChatsCache(items, { max = Number.MAX_SAFE_INTEGER, pinned = [], withMetadata = false } = {}) {
    const cache = getRecentChatsCacheState();
    const requestedMax = normalizeRequestedMax(max);
    const pinnedKeys = normalizePinnedKeySet(pinned);
    const nextItems = new Map();
    let nonPinnedCount = 0;

    cache.orderSeq += 1;
    const baseSeq = cache.orderSeq * 100000;

    if (Array.isArray(items)) {
        for (let index = 0; index < items.length; index += 1) {
            const entry = normalizeRecentChatItem(items[index], baseSeq - index);
            if (!entry) {
                continue;
            }
            nextItems.set(entry.key, entry);
            if (!pinnedKeys.has(entry.key)) {
                nonPinnedCount += 1;
            }
        }
    }

    cache.items = nextItems;
    cache.initialized = true;
    cache.withMetadata = Boolean(withMetadata);
    cache.knownLimit = Math.min(requestedMax, Number.MAX_SAFE_INTEGER);
    cache.hasAllChats = requestedMax === Number.MAX_SAFE_INTEGER || nonPinnedCount < requestedMax;
}

function queryRecentChatsCache({ max = Number.MAX_SAFE_INTEGER, pinned = [], withMetadata = false } = {}) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized) {
        return null;
    }

    const requestedMax = normalizeRequestedMax(max);
    const needMetadata = Boolean(withMetadata);
    if (needMetadata && !cache.withMetadata) {
        return null;
    }

    const pinnedKeys = normalizePinnedKeySet(pinned);
    for (const pinnedKey of pinnedKeys) {
        if (!cache.items.has(pinnedKey)) {
            return null;
        }
    }

    if (!cache.hasAllChats && requestedMax > cache.knownLimit) {
        return null;
    }

    const pinnedEntries = [];
    const regularEntries = [];
    for (const entry of cache.items.values()) {
        if (pinnedKeys.has(entry.key)) {
            pinnedEntries.push(entry);
        } else {
            regularEntries.push(entry);
        }
    }

    if (!cache.hasAllChats && regularEntries.length < requestedMax) {
        return null;
    }

    const compareEntries = (a, b) => {
        // Server returns items ordered by file mtime descending, not last_mes.
        // Preserve server order among untouched seeded items, while placing locally saved
        // items ahead by their actual save time (sortMs) / recency rank.
        if (a.updatedLocally !== b.updatedLocally) {
            return a.updatedLocally ? -1 : 1;
        }
        if (a.updatedLocally && b.updatedLocally) {
            if (b.sortMs !== a.sortMs) {
                return b.sortMs - a.sortMs;
            }
            return b.rank - a.rank;
        }
        return b.rank - a.rank;
    };

    pinnedEntries.sort(compareEntries);
    regularEntries.sort(compareEntries);

    const limit = requestedMax === Number.MAX_SAFE_INTEGER
        ? pinnedEntries.length + regularEntries.length
        : requestedMax + pinnedKeys.size;

    const combined = [...pinnedEntries, ...regularEntries].slice(0, limit);
    return combined.map(entry => cloneRecentChatItem(entry.item));
}

function buildEntryFromSavedChat({ avatar = '', group = '', fileName, chatArray, nowMs = Date.now(), withMetadata = false }) {
    const normalizedFileName = normalizeJsonlFileName(fileName);
    const key = buildRecentChatKey({ avatar, group, file_name: normalizedFileName });
    if (!key || !Array.isArray(chatArray)) {
        return null;
    }

    const lineCount = chatArray.length;
    const header = lineCount > 0 && chatArray[0] && typeof chatArray[0] === 'object' ? chatArray[0] : null;
    const lastRecord = lineCount > 0 && chatArray[lineCount - 1] && typeof chatArray[lineCount - 1] === 'object'
        ? chatArray[lineCount - 1]
        : null;

    let chatItems = 0;
    let isEmpty = true;
    let mes = '[The chat is empty]';
    let lastMes = new Date(Math.round(nowMs)).toISOString();

    if (lineCount > 0 && lastRecord) {
        chatItems = Math.max(0, lineCount - 1);
        isEmpty = lineCount === 1 && lastRecord.mes === undefined;
        mes = isEmpty ? '[The chat is empty]' : (lastRecord.mes || '[The message is empty]');
        lastMes = lastRecord.send_date || new Date(Math.round(nowMs)).toISOString();
    }

    const byteSize = estimateJsonlByteLength(chatArray);
    const item = {
        match: true,
        file_id: stripJsonlExtension(normalizedFileName),
        file_name: normalizedFileName,
        file_size: formatBytesLikeServer(byteSize),
        chat_items: chatItems,
        is_empty: isEmpty,
        mes,
        last_mes: lastMes,
    };

    if (group) {
        item.group = String(group);
    } else if (avatar) {
        item.avatar = String(avatar);
    }

    if (withMetadata && header?.chat_metadata && typeof header.chat_metadata === 'object') {
        item.chat_metadata = header.chat_metadata;
    }

    return {
        key,
        item,
        sortMs: nowMs,
        updatedLocally: true,
    };
}

function upsertRecentChatEntry(entry) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized || !entry?.key) {
        return;
    }
    cache.orderSeq += 1;
    cache.items.set(entry.key, {
        ...entry,
        updatedLocally: true,
        rank: cache.orderSeq * 100000,
    });
    cache.stats.updates += 1;
    pruneRecentChatsCache(cache);
}

function pruneRecentChatsCache(cache) {
    if (!cache || cache.hasAllChats || cache.knownLimit === Number.MAX_SAFE_INTEGER) {
        return;
    }
    const maxRetained = Math.max(cache.knownLimit, 15) + RECENT_CHATS_MAX_STORED_EXTRA;
    if (cache.items.size <= maxRetained) {
        return;
    }
    const entries = [...cache.items.values()].sort((a, b) => {
        if (a.updatedLocally !== b.updatedLocally) {
            return a.updatedLocally ? -1 : 1;
        }
        if (a.updatedLocally && b.updatedLocally && b.sortMs !== a.sortMs) {
            return b.sortMs - a.sortMs;
        }
        return b.rank - a.rank;
    });
    cache.items = new Map(entries.slice(0, maxRetained).map(entry => [entry.key, entry]));
}

function findGroupIdForChatId(chatId) {
    const target = stripJsonlExtension(chatId);
    if (!target || !Array.isArray(groups)) {
        return '';
    }
    const match = groups.find(group => group && (
        group.chat_id === target
        || (Array.isArray(group.chats) && group.chats.includes(target))
    ));
    return match?.id ? String(match.id) : '';
}

function applySavedCharacterChatToCache(body) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized || !body || typeof body !== 'object') {
        return;
    }
    const avatar = String(body.avatar_url || '').trim();
    const fileName = String(body.file_name || '').trim();
    if (!avatar || !fileName || !Array.isArray(body.chat)) {
        return;
    }
    const entry = buildEntryFromSavedChat({
        avatar,
        fileName,
        chatArray: body.chat,
        nowMs: Date.now(),
        withMetadata: cache.withMetadata,
    });
    if (entry) {
        upsertRecentChatEntry(entry);
    }
}

function applySavedGroupChatToCache(body) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized || !body || typeof body !== 'object') {
        return;
    }
    const chatId = String(body.id || '').trim();
    if (!chatId || !Array.isArray(body.chat)) {
        return;
    }
    const groupId = findGroupIdForChatId(chatId);
    if (!groupId) {
        invalidateRecentChatsCache('group-save-unresolved-group');
        return;
    }
    const entry = buildEntryFromSavedChat({
        group: groupId,
        fileName: chatId,
        chatArray: body.chat,
        nowMs: Date.now(),
        withMetadata: cache.withMetadata,
    });
    if (entry) {
        upsertRecentChatEntry(entry);
    }
}

function applyDeletedCharacterChatToCache(body) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized || !body || typeof body !== 'object') {
        return;
    }
    const key = buildRecentChatKey({
        avatar: body.avatar_url,
        file_name: body.chatfile,
    });
    if (!key || !cache.items.has(key)) {
        return;
    }
    cache.items.delete(key);
    cache.stats.updates += 1;
    if (!cache.hasAllChats) {
        invalidateRecentChatsCache('delete-character-chat-backfill');
    }
}

function applyDeletedGroupChatToCache(body) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized || !body || typeof body !== 'object') {
        return;
    }
    const targetFileName = normalizeJsonlFileName(body.id);
    if (!targetFileName) {
        return;
    }
    let removed = false;
    for (const [key, entry] of cache.items.entries()) {
        if (entry.item.group && entry.item.file_name === targetFileName) {
            cache.items.delete(key);
            removed = true;
        }
    }
    if (removed) {
        cache.stats.updates += 1;
        if (!cache.hasAllChats) {
            invalidateRecentChatsCache('delete-group-chat-backfill');
        }
    }
}

function applyRenamedChatToCache(body, responseData = null) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized || !body || typeof body !== 'object') {
        return;
    }
    const isGroup = Boolean(body.is_group);
    const oldFileName = normalizeJsonlFileName(body.original_file);
    const newFileName = normalizeJsonlFileName(responseData?.sanitizedFileName || body.renamed_file);
    if (!oldFileName || !newFileName) {
        return;
    }

    if (isGroup) {
        let matchedEntry = null;
        for (const [key, entry] of cache.items.entries()) {
            if (entry.item.group && entry.item.file_name === oldFileName) {
                matchedEntry = { key, entry };
                break;
            }
        }
        if (!matchedEntry) {
            return;
        }
        cache.items.delete(matchedEntry.key);
        const updatedItem = {
            ...matchedEntry.entry.item,
            file_id: stripJsonlExtension(newFileName),
            file_name: newFileName,
        };
        const nextKey = buildRecentChatKey({
            group: updatedItem.group,
            file_name: newFileName,
        });
        if (nextKey) {
            cache.items.set(nextKey, {
                ...matchedEntry.entry,
                key: nextKey,
                item: updatedItem,
            });
            cache.stats.updates += 1;
        }
        return;
    }

    const avatar = String(body.avatar_url || '').trim();
    const oldKey = buildRecentChatKey({ avatar, file_name: oldFileName });
    const existing = oldKey ? cache.items.get(oldKey) : null;
    if (!existing) {
        return;
    }
    cache.items.delete(oldKey);
    const updatedItem = {
        ...existing.item,
        file_id: stripJsonlExtension(newFileName),
        file_name: newFileName,
    };
    const nextKey = buildRecentChatKey({ avatar, file_name: newFileName });
    if (nextKey) {
        cache.items.set(nextKey, {
            ...existing,
            key: nextKey,
            item: updatedItem,
        });
        cache.stats.updates += 1;
    }
}

function applyDeletedCharacterToCache(avatar) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized) {
        return;
    }
    const targetAvatar = String(avatar || '').trim();
    if (!targetAvatar) {
        return;
    }
    let removed = false;
    for (const [key, entry] of cache.items.entries()) {
        if (entry.item.avatar === targetAvatar) {
            cache.items.delete(key);
            removed = true;
        }
    }
    if (removed) {
        cache.stats.updates += 1;
        if (!cache.hasAllChats) {
            invalidateRecentChatsCache('delete-character-backfill');
        }
    }
}

function applyRenamedCharacterToCache(oldAvatar, newAvatar) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized) {
        return;
    }
    const prev = String(oldAvatar || '').trim();
    const next = String(newAvatar || '').trim();
    if (!prev || !next || prev === next) {
        return;
    }
    const updates = [];
    for (const [key, entry] of cache.items.entries()) {
        if (entry.item.avatar === prev) {
            updates.push({ oldKey: key, entry });
        }
    }
    for (const { oldKey, entry } of updates) {
        cache.items.delete(oldKey);
        const updatedItem = { ...entry.item, avatar: next };
        const nextKey = buildRecentChatKey({ avatar: next, file_name: updatedItem.file_name });
        if (nextKey) {
            cache.items.set(nextKey, {
                ...entry,
                key: nextKey,
                item: updatedItem,
            });
            cache.stats.updates += 1;
        }
    }
}

function applyDeletedGroupToCache(groupId) {
    const cache = getRecentChatsCacheState();
    if (!cache.initialized) {
        return;
    }
    const targetGroup = String(groupId || '').trim();
    if (!targetGroup) {
        return;
    }
    let removed = false;
    for (const [key, entry] of cache.items.entries()) {
        if (entry.item.group === targetGroup) {
            cache.items.delete(key);
            removed = true;
        }
    }
    if (removed) {
        cache.stats.updates += 1;
        if (!cache.hasAllChats) {
            invalidateRecentChatsCache('delete-group-backfill');
        }
    }
}

function getRequestUrl(input) {
    try {
        const rawUrl = typeof input === 'string'
            ? input
            : (typeof URL !== 'undefined' && input instanceof URL)
                ? input.href
                : (typeof Request !== 'undefined' && input instanceof Request)
                    ? input.url
                    : '';
        if (!rawUrl) {
            return null;
        }
        return new URL(rawUrl, location.href);
    } catch {
        return null;
    }
}

function getRequestMethod(input, init) {
    return String(init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')).toUpperCase();
}

function getContentEncoding(input, init) {
    try {
        if (init?.headers) {
            return new Headers(init.headers).get('content-encoding') || '';
        }
        if (typeof Request !== 'undefined' && input instanceof Request) {
            return input.headers.get('content-encoding') || '';
        }
    } catch {
        // Ignore malformed header bags.
    }
    return '';
}

async function gunzipToText(bytes) {
    if (typeof DecompressionStream !== 'function') {
        return null;
    }
    try {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return await new Response(stream).text();
    } catch {
        return null;
    }
}

async function readPossiblyCompressedJsonBody(input, init) {
    const contentEncoding = getContentEncoding(input, init).toLowerCase();
    const isGzip = contentEncoding.includes('gzip');
    const hasInitBody = Boolean(init && Object.prototype.hasOwnProperty.call(init, 'body'));
    const body = hasInitBody ? init.body : undefined;

    if (hasInitBody) {
        if (typeof body === 'string') {
            return tryParseJson(body);
        }
        if (isGzip) {
            const text = await gunzipToText(body);
            return text ? tryParseJson(text) : null;
        }
        if (typeof Blob !== 'undefined' && body instanceof Blob) {
            return tryParseJson(await body.text());
        }
        if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
            const decoded = typeof TextDecoder === 'function' ? new TextDecoder().decode(body) : '';
            return decoded ? tryParseJson(decoded) : null;
        }
        return null;
    }

    if (typeof Request !== 'undefined' && input instanceof Request && !input.bodyUsed && input.body) {
        try {
            if (isGzip) {
                const buffer = await input.clone().arrayBuffer();
                const text = await gunzipToText(buffer);
                return text ? tryParseJson(text) : null;
            }
            return await input.clone().json().catch(() => null);
        } catch {
            return null;
        }
    }

    return null;
}

function tryParseJson(text) {
    if (typeof text !== 'string' || !text) {
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function buildCachedRecentChatsResponse(items) {
    return new Response(JSON.stringify(items), {
        status: 200,
        statusText: 'OK',
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-BaiBaiToolkit-Recent-Cache': 'hit',
        },
    });
}

const MUTATION_INVALIDATE_PATHS = new Set([
    '/api/chats/import',
    '/api/chats/group/import',
]);

const MUTATION_TRACKED_PATHS = new Set([
    '/api/chats/save',
    '/api/chats/group/save',
    '/api/chats/delete',
    '/api/chats/group/delete',
    '/api/chats/rename',
    '/api/characters/delete',
    '/api/characters/rename',
    '/api/groups/delete',
]);

function installWelcomeRecentChatCacheEventListeners() {
    if (extensionState[RECENT_CHATS_CACHE_EVENT_KEY]) {
        return;
    }
    extensionState[RECENT_CHATS_CACHE_EVENT_KEY] = true;

    if (typeof eventSource?.on !== 'function') {
        return;
    }

    if (event_types?.CHARACTER_RENAMED) {
        eventSource.on(event_types.CHARACTER_RENAMED, (oldAvatar, newAvatar) => {
            applyRenamedCharacterToCache(oldAvatar, newAvatar);
        });
    }

    if (event_types?.CHARACTER_DELETED) {
        eventSource.on(event_types.CHARACTER_DELETED, (payload) => {
            const avatar = payload?.character?.avatar || payload?.avatar;
            if (avatar) {
                applyDeletedCharacterToCache(avatar);
            } else {
                invalidateRecentChatsCache('character-deleted-event');
            }
        });
    }
}

function installWelcomeRecentChatCacheFetchHook() {
    installWelcomeRecentChatCacheEventListeners();

    const existing = globalThis[RECENT_CHATS_CACHE_FETCH_KEY];
    if (existing?.wrappedFetch) {
        existing.isEnabled = isWelcomeRecentChatCacheEnabled;
        return existing;
    }

    const originalFetch = globalThis.fetch;
    if (typeof originalFetch !== 'function') {
        return null;
    }

    const hookState = {
        originalFetch: originalFetch.bind(globalThis),
        wrappedFetch: null,
        isEnabled: isWelcomeRecentChatCacheEnabled,
        invalidate: invalidateRecentChatsCache,
        getCacheState: getRecentChatsCacheState,
    };

    hookState.wrappedFetch = async function baiBaiToolkitRecentChatsCacheFetch(input, init) {
        const url = getRequestUrl(input);
        const method = getRequestMethod(input, init);

        if (!url || url.origin !== location.origin || method !== 'POST') {
            return hookState.originalFetch(input, init);
        }

        const pathname = url.pathname;

        if (pathname === RECENT_CHATS_PATH) {
            if (!hookState.isEnabled()) {
                return hookState.originalFetch(input, init);
            }

            const requestBody = await readPossiblyCompressedJsonBody(input, init) || {};
            const queryParams = {
                max: requestBody.max,
                pinned: Array.isArray(requestBody.pinned) ? requestBody.pinned : [],
                withMetadata: Boolean(requestBody.metadata),
            };

            const cached = queryRecentChatsCache(queryParams);
            if (cached) {
                getRecentChatsCacheState().stats.hits += 1;
                return buildCachedRecentChatsResponse(cached);
            }

            const cacheBeforeFetch = getRecentChatsCacheState();
            const requestMutationEpoch = cacheBeforeFetch.mutationEpoch;
            cacheBeforeFetch.stats.misses += 1;
            const response = await hookState.originalFetch(input, init);
            if (response?.ok && hookState.isEnabled() && getRecentChatsCacheState().mutationEpoch === requestMutationEpoch) {
                const payload = await response.clone().json().catch(() => null);
                if (Array.isArray(payload)) {
                    seedRecentChatsCache(payload, queryParams);
                }
            }
            return response;
        }

        const cache = getRecentChatsCacheState();
        if (MUTATION_INVALIDATE_PATHS.has(pathname)) {
            const response = await hookState.originalFetch(input, init);
            if (response?.ok) {
                cache.mutationEpoch += 1;
                if (cache.initialized) {
                    invalidateRecentChatsCache(`mutation:${pathname}`);
                }
            }
            return response;
        }

        if (MUTATION_TRACKED_PATHS.has(pathname)) {
            // Read body before forwarding so Request streams are still intact if cloned.
            const bodyPromise = cache.initialized
                ? readPossiblyCompressedJsonBody(input, init).catch(() => null)
                : null;
            const response = await hookState.originalFetch(input, init);
            if (!response?.ok) {
                return response;
            }

            cache.mutationEpoch += 1;
            if (!cache.initialized) {
                return response;
            }

            const body = await bodyPromise;
            if (!body) {
                invalidateRecentChatsCache(`unreadable-body:${pathname}`);
                return response;
            }

            if (pathname === '/api/chats/save') {
                applySavedCharacterChatToCache(body);
            } else if (pathname === '/api/chats/group/save') {
                applySavedGroupChatToCache(body);
            } else if (pathname === '/api/chats/delete') {
                applyDeletedCharacterChatToCache(body);
            } else if (pathname === '/api/chats/group/delete') {
                applyDeletedGroupChatToCache(body);
            } else if (pathname === '/api/chats/rename') {
                const responseData = await response.clone().json().catch(() => null);
                applyRenamedChatToCache(body, responseData);
            } else if (pathname === '/api/characters/delete') {
                applyDeletedCharacterToCache(body.avatar_url);
            } else if (pathname === '/api/characters/rename') {
                const responseData = await response.clone().json().catch(() => null);
                if (responseData?.avatar) {
                    applyRenamedCharacterToCache(body.avatar_url, responseData.avatar);
                } else {
                    invalidateRecentChatsCache('character-rename-no-avatar');
                }
            } else if (pathname === '/api/groups/delete') {
                applyDeletedGroupToCache(body.id);
            }
            return response;
        }

        return hookState.originalFetch(input, init);
    };

    hookState.wrappedFetch[RECENT_CHATS_CACHE_FETCH_KEY] = true;
    globalThis[RECENT_CHATS_CACHE_FETCH_KEY] = hookState;
    globalThis.fetch = hookState.wrappedFetch;
    return hookState;
}

function applyWelcomeRecentChatCacheOptimization() {
    if (!isWelcomeRecentChatCacheEnabled()) {
        invalidateRecentChatsCache('disabled');
        return;
    }
    installWelcomeRecentChatCacheFetchHook();
}

export {
    applyDeletedCharacterChatToCache,
    applyDeletedCharacterToCache,
    applyDeletedGroupChatToCache,
    applyDeletedGroupToCache,
    applyRenamedCharacterToCache,
    applyRenamedChatToCache,
    applySavedCharacterChatToCache,
    applySavedGroupChatToCache,
    applyWelcomeRecentChatCacheOptimization,
    buildEntryFromSavedChat,
    buildRecentChatKey,
    formatBytesLikeServer,
    getRecentChatsCacheState,
    installWelcomeRecentChatCacheFetchHook,
    invalidateRecentChatsCache,
    queryRecentChatsCache,
    seedRecentChatsCache,
};
