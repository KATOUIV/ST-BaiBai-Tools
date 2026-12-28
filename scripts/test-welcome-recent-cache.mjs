import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { parse } from 'espree';
import * as chatConstants from '../src/chat/constants.js';

async function loadWelcomeRecentCacheHarness({ groups = [], settings = { welcomeRecentChatCacheEnabled: true }, serverHandler } = {}) {
    const extensionState = {};
    const listeners = new Map();
    const eventSource = {
        on(type, fn) {
            if (!listeners.has(type)) {
                listeners.set(type, []);
            }
            listeners.get(type).push(fn);
        },
        emit(type, ...args) {
            for (const fn of listeners.get(type) || []) {
                fn(...args);
            }
        },
    };
    const event_types = {
        CHARACTER_RENAMED: 'character_renamed',
        CHARACTER_DELETED: 'characterDeleted',
    };

    const serverCalls = [];
    const baseFetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        const parsed = new URL(url, 'http://127.0.0.1:8000');
        let body = null;
        if (init?.body && typeof init.body === 'string') {
            body = JSON.parse(init.body);
        }
        serverCalls.push({ pathname: parsed.pathname, method: init?.method || 'GET', body, init });
        if (typeof serverHandler === 'function') {
            return serverHandler(parsed.pathname, body, init);
        }
        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    };

    const context = vm.createContext({
        console,
        Date,
        Map,
        Set,
        URL,
        Headers,
        Request,
        Response,
        Blob,
        TextEncoder,
        TextDecoder,
        CompressionStream: globalThis.CompressionStream,
        DecompressionStream: globalThis.DecompressionStream,
        structuredClone: globalThis.structuredClone,
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: baseFetch,
    });
    context.globalThis = context;

    const code = await readFile(new URL('../src/chat/welcomeRecentCache.js', import.meta.url), 'utf8');
    const imports = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }).body
        .filter(node => node.type === 'ImportDeclaration');

    const mocks = {
        '@sillytavern/script': { event_types, eventSource },
        '@sillytavern/scripts/group-chats': { groups },
        './constants.js': chatConstants,
        './state.js': { LOG_PREFIX: '[test]', extensionState, settings },
    };

    const deps = new Map();
    const module = new vm.SourceTextModule(code, {
        context,
        identifier: 'welcomeRecentCache.js',
        initializeImportMeta: meta => {
            meta.url = new URL('../src/chat/welcomeRecentCache.js', import.meta.url).href;
        },
    });
    await module.link(source => {
        if (!deps.has(source)) {
            const values = mocks[source] || {};
            const names = new Set(Object.keys(values));
            for (const entry of imports.filter(item => item.source.value === source)) {
                for (const spec of entry.specifiers) {
                    if (spec.type === 'ImportSpecifier') names.add(spec.imported.name);
                    if (spec.type === 'ImportDefaultSpecifier') names.add('default');
                }
            }
            deps.set(source, new vm.SyntheticModule([...names], function () {
                for (const name of names) {
                    this.setExport(name, values[name]);
                }
            }, { context }));
        }
        return deps.get(source);
    });
    await module.evaluate();

    return {
        exports: module.namespace,
        context,
        settings,
        extensionState,
        eventSource,
        event_types,
        serverCalls,
    };
}

function makeRecentItem({ avatar, group, name, mes = 'hello', chatItems = 2, lastMes = '2026-04-01T10:00:00.000Z', size = '1KB' }) {
    const item = {
        file_id: name,
        file_name: `${name}.jsonl`,
        file_size: size,
        chat_items: chatItems,
        is_empty: chatItems === 0,
        mes,
        last_mes: lastMes,
    };
    if (group) item.group = group;
    else item.avatar = avatar;
    return item;
}

test('caches /api/chats/recent and serves subsequent homepage returns without server refetch', async () => {
    const initialList = [
        makeRecentItem({ avatar: 'alice.png', name: 'chat-a', mes: 'hi a', lastMes: '2026-04-02T10:00:00.000Z' }),
        makeRecentItem({ avatar: 'bob.png', name: 'chat-b', mes: 'hi b', lastMes: '2026-04-01T10:00:00.000Z' }),
    ];

    const h = await loadWelcomeRecentCacheHarness({
        serverHandler: (pathname) => {
            if (pathname === '/api/chats/recent') {
                return new Response(JSON.stringify(initialList), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
    });

    h.exports.installWelcomeRecentChatCacheFetchHook();

    // First call hits server and seeds cache (2 < 15 -> hasAllChats = true)
    const r1 = await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ max: 15, pinned: [] }),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.headers.get('X-BaiBaiToolkit-Recent-Cache'), null);
    assert.equal((await r1.json()).length, 2);
    assert.equal(h.serverCalls.filter(c => c.pathname === '/api/chats/recent').length, 1);

    // Second call (e.g., returning to homepage after closing a chat) hits cache
    const r2 = await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ max: 15, pinned: [] }),
    });
    assert.equal(r2.headers.get('X-BaiBaiToolkit-Recent-Cache'), 'hit');
    const data2 = await r2.json();
    assert.equal(data2.length, 2);
    assert.equal(data2[0].file_id, 'chat-a');
    assert.equal(h.serverCalls.filter(c => c.pathname === '/api/chats/recent').length, 1);
});

test('updates cache locally on /api/chats/save (plain and gzip), /api/chats/group/save, rename, and pin changes', async () => {
    const initialList = [
        makeRecentItem({ avatar: 'alice.png', name: 'chat-a', mes: 'old a', chatItems: 1, lastMes: '2026-04-02T10:00:00.000Z' }),
        makeRecentItem({ avatar: 'bob.png', name: 'chat-b', mes: 'old b', chatItems: 2, lastMes: '2026-04-01T10:00:00.000Z' }),
        makeRecentItem({ group: 'grp-1', name: 'group-chat-1', mes: 'old g', chatItems: 3, lastMes: '2026-04-01T09:00:00.000Z' }),
    ];

    const h = await loadWelcomeRecentCacheHarness({
        groups: [{ id: 'grp-1', chat_id: 'group-chat-1', chats: ['group-chat-1'] }],
        serverHandler: (pathname, body) => {
            if (pathname === '/api/chats/recent') {
                return new Response(JSON.stringify(initialList), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            if (pathname === '/api/chats/rename') {
                const sanitized = String(body.renamed_file || '').replace(/\.jsonl$/, '');
                return new Response(JSON.stringify({ ok: true, sanitizedFileName: sanitized }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        },
    });

    h.exports.installWelcomeRecentChatCacheFetchHook();

    // Seed cache
    await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 15, pinned: [] }),
    });

    // Save Bob's chat with a new message -> Bob should move to #1 with updated mes & chat_items
    const savePayload = {
        ch_name: 'Bob',
        avatar_url: 'bob.png',
        file_name: 'chat-b',
        chat: [
            { chat_metadata: { integrity: 'x' }, user_name: 'unused', character_name: 'unused' },
            { name: 'User', mes: 'hello bob', send_date: '2026-04-03T01:00:00.000Z' },
            { name: 'Bob', mes: 'latest reply from bob', send_date: '2026-04-03T01:05:00.000Z' },
        ],
    };
    await h.context.fetch('/api/chats/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(savePayload),
    });

    const afterSave = await (await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 15, pinned: [] }),
    })).json();
    assert.equal(afterSave[0].avatar, 'bob.png');
    assert.equal(afterSave[0].mes, 'latest reply from bob');
    assert.equal(afterSave[0].chat_items, 2);
    assert.equal(afterSave[0].is_empty, false);
    assert.equal(afterSave[0].last_mes, '2026-04-03T01:05:00.000Z');
    assert.equal(h.serverCalls.filter(c => c.pathname === '/api/chats/recent').length, 1);

    // Gzip-compressed /api/chats/group/save (mirrors ST compressRequest)
    const groupSaveJson = JSON.stringify({
        id: 'group-chat-1',
        chat: [
            { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            { name: 'Alice', mes: 'compressed group message', send_date: '2026-04-03T02:00:00.000Z' },
        ],
    });
    const gzStream = new Blob([groupSaveJson]).stream().pipeThrough(new CompressionStream('gzip'));
    const gzBytes = new Uint8Array(await new Response(gzStream).arrayBuffer());
    await h.context.fetch('/api/chats/group/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
        body: gzBytes,
    });

    const afterGroupSave = await (await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 15, pinned: [] }),
    })).json();
    assert.equal(afterGroupSave[0].group, 'grp-1');
    assert.equal(afterGroupSave[0].mes, 'compressed group message');
    assert.equal(afterGroupSave[0].chat_items, 1);

    // Rename Alice's chat -> updated in cache without refetch
    await h.context.fetch('/api/chats/rename', {
        method: 'POST',
        body: JSON.stringify({
            is_group: false,
            avatar_url: 'alice.png',
            original_file: 'chat-a.jsonl',
            renamed_file: 'chat-a-renamed.jsonl',
        }),
    });

    // Pin renamed chat -> appears first without server refetch
    const afterPin = await (await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({
            max: 15,
            pinned: [{ avatar: 'alice.png', group: '', file_name: 'chat-a-renamed.jsonl' }],
        }),
    })).json();
    assert.equal(afterPin[0].avatar, 'alice.png');
    assert.equal(afterPin[0].file_id, 'chat-a-renamed');
    assert.equal(afterPin[0].file_name, 'chat-a-renamed.jsonl');
    assert.equal(h.serverCalls.filter(c => c.pathname === '/api/chats/recent').length, 1);
});

test('falls back to server when max increases beyond cached limit, pinned item is missing, or deletion requires backfill', async () => {
    let fetchCount = 0;
    const makeBatch = (count) => Array.from({ length: count }, (_, idx) => makeRecentItem({
        avatar: `char-${idx}.png`,
        name: `chat-${idx}`,
        mes: `msg ${idx}`,
        lastMes: new Date(Date.UTC(2026, 3, 10) - idx * 60000).toISOString(),
    }));

    const h = await loadWelcomeRecentCacheHarness({
        serverHandler: (pathname, body) => {
            if (pathname === '/api/chats/recent') {
                fetchCount += 1;
                const max = Number(body?.max || 15);
                return new Response(JSON.stringify(makeBatch(max)), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
    });

    h.exports.installWelcomeRecentChatCacheFetchHook();

    // Seed with max = 3 (server returned 3 === max -> hasAllChats = false)
    await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 3, pinned: [] }),
    });
    assert.equal(fetchCount, 1);

    // Decreasing max (3 -> 2) still hits cache
    const smaller = await (await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 2, pinned: [] }),
    })).json();
    assert.equal(smaller.length, 2);
    assert.equal(fetchCount, 1);

    // Increasing max (3 -> 5) misses cache and fetches 5 from server
    const larger = await (await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 5, pinned: [] }),
    })).json();
    assert.equal(larger.length, 5);
    assert.equal(fetchCount, 2);

    // Deleting a chat that IS in cache (when !hasAllChats) invalidates so next call backfills slot #5
    await h.context.fetch('/api/chats/delete', {
        method: 'POST',
        body: JSON.stringify({ avatar_url: 'char-0.png', chatfile: 'chat-0.jsonl' }),
    });
    await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 5, pinned: [] }),
    });
    assert.equal(fetchCount, 3);

    // Requesting a pinned chat not in cache misses cache and fetches from server
    await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 5, pinned: [{ avatar: 'unseen.png', file_name: 'old.jsonl' }] }),
    });
    assert.equal(fetchCount, 4);
});

test('does not poison cache if a mutation finishes while /api/chats/recent is in flight, and respects disable toggle', async () => {
    let resolveRecent;
    let recentCallCount = 0;

    const h = await loadWelcomeRecentCacheHarness({
        serverHandler: (pathname) => {
            if (pathname === '/api/chats/recent') {
                recentCallCount += 1;
                if (recentCallCount === 1) {
                    return new Promise(resolve => {
                        resolveRecent = () => resolve(new Response(JSON.stringify([
                            makeRecentItem({ avatar: 'alice.png', name: 'chat-a', mes: 'stale' }),
                        ]), { status: 200 }));
                    });
                }
                return new Response(JSON.stringify([
                    makeRecentItem({ avatar: 'alice.png', name: 'chat-a', mes: 'fresh' }),
                ]), { status: 200 });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
    });

    h.exports.installWelcomeRecentChatCacheFetchHook();

    const inFlightRecent = h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 15, pinned: [] }),
    });

    // Mutation completes while first recent fetch is still in flight
    await h.context.fetch('/api/chats/save', {
        method: 'POST',
        body: JSON.stringify({
            avatar_url: 'alice.png',
            file_name: 'chat-a',
            chat: [{ chat_metadata: {} }, { name: 'Alice', mes: 'fresh', send_date: '2026-04-03T10:00:00.000Z' }],
        }),
    });

    resolveRecent();
    await inFlightRecent;

    // Cache should NOT have seeded the stale response; next call fetches fresh data
    const r2 = await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 15, pinned: [] }),
    });
    assert.equal(r2.headers.get('X-BaiBaiToolkit-Recent-Cache'), null);
    assert.equal((await r2.json())[0].mes, 'fresh');
    assert.equal(recentCallCount, 2);

    // Disabling feature invalidates cache and passes through to server
    h.settings.welcomeRecentChatCacheEnabled = false;
    h.exports.applyWelcomeRecentChatCacheOptimization();
    const r3 = await h.context.fetch('/api/chats/recent', {
        method: 'POST',
        body: JSON.stringify({ max: 15, pinned: [] }),
    });
    assert.equal(r3.headers.get('X-BaiBaiToolkit-Recent-Cache'), null);
    assert.equal(recentCallCount, 3);
});
