import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function loadSourceModule(relPath, stubMap, context) {
    const filePath = path.resolve(__dirname, relPath);
    const source = await fs.readFile(filePath, 'utf8');
    const mod = new vm.SourceTextModule(source, {
        context,
        identifier: filePath,
    });
    await mod.link(async specifier => {
        if (!Object.prototype.hasOwnProperty.call(stubMap, specifier)) {
            throw new Error(`Unexpected import "${specifier}" from ${relPath}`);
        }
        const exportsObj = stubMap[specifier];
        const exportNames = Object.keys(exportsObj);
        const synthetic = new vm.SyntheticModule(
            exportNames,
            function () {
                for (const key of exportNames) {
                    this.setExport(key, exportsObj[key]);
                }
            },
            { context, identifier: `stub:${specifier}` },
        );
        await synthetic.link(() => {
            throw new Error('SyntheticModule should not have dependencies');
        });
        await synthetic.evaluate();
        return synthetic;
    });
    await mod.evaluate();
    return mod.namespace;
}

function createEventSource() {
    const listeners = new Map();
    return {
        on(type, fn) {
            if (!listeners.has(type)) {
                listeners.set(type, new Set());
            }
            listeners.get(type).add(fn);
        },
        emit(type, ...args) {
            for (const fn of listeners.get(type) || []) {
                fn(...args);
            }
        },
    };
}

async function createSaveGenerateTestHarness({ saveWaitTimeoutMs = 150, pollIntervalMs = 20, originalFetchImpl } = {}) {
    const eventSource = createEventSource();
    const sessionStorageMap = new Map();
    const localStorageMap = new Map();

    const context = vm.createContext({
        console,
        Map,
        Set,
        URL,
        URLSearchParams,
        Headers,
        Request,
        Response,
        ReadableStream,
        TextEncoder,
        TextDecoder,
        AbortController,
        setTimeout,
        clearTimeout,
        Date,
        Promise,
        __BBT_VERSION__: '1.2.3',
        window: {},
        location: { origin: 'http://127.0.0.1:8000', href: 'http://127.0.0.1:8000/' },
        document: {
            getElementById: () => null,
            createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
            head: { appendChild() {} },
            body: { appendChild() {} },
            addEventListener() {},
            querySelectorAll: () => [],
        },
        sessionStorage: {
            getItem: key => (sessionStorageMap.has(key) ? sessionStorageMap.get(key) : null),
            setItem: (key, val) => sessionStorageMap.set(key, String(val)),
            removeItem: key => sessionStorageMap.delete(key),
        },
        localStorage: {
            getItem: key => (localStorageMap.has(key) ? localStorageMap.get(key) : null),
            setItem: (key, val) => localStorageMap.set(key, String(val)),
            removeItem: key => localStorageMap.delete(key),
        },
        fetch: originalFetchImpl,
    });
    context.globalThis = context;
    context.window = context;

    const settings = { saveGenerateEnabled: true };
    const chat = [
        { is_user: true, mes: 'hello' },
        { is_user: false, mes: 'reply 1', name: 'Alice' },
    ];

    const event_types = {
        GENERATION_STARTED: 'generation_started',
        GENERATION_AFTER_COMMANDS: 'generation_after_commands',
        CHAT_CHANGED: 'chat_changed',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_SENT: 'message_sent',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_EDITED: 'message_edited',
        MESSAGE_SWIPED: 'message_swiped',
        GENERATION_ENDED: 'generation_ended',
        GENERATION_STOPPED: 'generation_stopped',
    };

    const featureConstants = await loadSourceModule('../src/features/constants.js', {
        '@sillytavern/script': { event_types },
    }, context);

    const saveGenerate = await loadSourceModule('../src/features/saveGenerate.js', {
        '../saveGenerateDisplay.js': { SaveGenerateDisplay: class {} },
        '@sillytavern/script': {
            characters: [{ name: 'Alice', avatar: 'alice.png' }],
            chat,
            event_types,
            eventSource,
            getCurrentChatId: () => 'chat-alice-1',
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'test-token' }),
            reloadCurrentChat: async () => {},
            this_chid: 0,
            name2: 'Alice',
        },
        '@sillytavern/scripts/group-chats': { selected_group: null },
        '@sillytavern/scripts/slash-commands': { sendMessageAs: async () => {} },
        './constants.js': {
            ...featureConstants,
            SAVE_GENERATE_SAVE_WAIT_TIMEOUT_MS: saveWaitTimeoutMs,
            SAVE_GENERATE_POLL_INTERVAL_MS: pollIntervalMs,
            SAVE_GENERATE_LOCAL_REQUEST_GUARD_RELEASE_DELAY_MS: 5,
        },
        './gzipHook.js': {
            buildFetchHeaders: headers => new Headers(headers || {}),
            copyFetchRequestOptions: (_input, init) => ({ ...(init || {}) }),
            getFetchRequestMethod: (_input, init) => String(init?.method || 'GET').toUpperCase(),
            getFetchRequestUrl: input => (typeof input === 'string' ? input : String(input?.url || '')),
        },
        './state.js': { settings },
        './generateRequest.js': {
            getCompleteResponseToolName: () => '',
            getGenerationRequestId: () => '',
            markGenerationRequest: () => {},
        },
        '../chat/welcomeRecentCache.js': {
            invalidateRecentChatsCache: () => {},
        },
        './util.js': {
            readFetchJsonBody: async (_input, init) => {
                if (typeof init?.body === 'string') {
                    return JSON.parse(init.body);
                }
                return null;
            },
        },
    }, context);

    return { saveGenerate, context, sessionStorageMap };
}

function makeSaveInit(overrides = {}) {
    return {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            avatar_url: 'alice.png',
            file_name: 'chat-alice-1',
            ch_name: 'Alice',
            chat: [{ mes: 'hello' }, { mes: 'reply 1' }],
            ...overrides,
        }),
    };
}

test('Issue #53: stuck streaming SSE job fails open to native /api/chats/save after bounded wait', async () => {
    const calls = [];
    const { saveGenerate } = await createSaveGenerateTestHarness({
        saveWaitTimeoutMs: 80,
        pollIntervalMs: 15,
        originalFetchImpl: async (url, init) => {
            calls.push(String(url));
            if (String(url).endsWith('/events')) {
                // SSE stream that sends one streaming update and then hangs indefinitely.
                const encoder = new TextEncoder();
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(encoder.encode('event: status\ndata: {"id":"job-stuck","status":"streaming"}\n\n'));
                        // Intentionally never closes to simulate a stuck streaming job.
                    },
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            }
            if (String(url) === '/api/chats/save') {
                return new Response(JSON.stringify({ ok: true, savedBy: 'native' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        },
    });

    const state = {
        originalFetch: async (url, init) => {
            calls.push(String(url));
            if (String(url).endsWith('/events')) {
                const encoder = new TextEncoder();
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(encoder.encode('event: status\ndata: {"id":"job-stuck","status":"streaming"}\n\n'));
                    },
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            }
            if (String(url) === '/api/chats/save') {
                return new Response(JSON.stringify({ ok: true, savedBy: 'native' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        },
        pendingJobs: [{
            id: 'job-stuck',
            status: 'streaming',
            createdAt: Date.now(),
            consumed: false,
            save: { avatar_url: 'alice.png', file_name: 'chat-alice-1', ch_name: 'Alice', chatId: 'chat-alice-1' },
        }],
        localRequestGuards: new Map(),
        localRequestGuardSerial: 0,
        activeSaveGenerateCancelTarget: { id: 'job-stuck', chatId: 'chat-alice-1' },
    };

    const startedAt = Date.now();
    const response = await saveGenerate.maybeHandleSaveGenerateSaveRequest(state, '/api/chats/save', makeSaveInit());
    const elapsedMs = Date.now() - startedAt;

    assert.ok(response, 'should handle save request');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.savedBy, 'native', 'must fall through to native /api/chats/save instead of blocking forever');
    assert.ok(elapsedMs < 1000, `expected bounded wait (<1000ms), got ${elapsedMs}ms`);
    assert.equal(state.pendingJobs.length, 0, 'consumed record should be cleaned up after native save succeeds');
    assert.ok(calls.includes('/api/chats/save'), 'native /api/chats/save must be invoked');
    assert.equal(
        saveGenerate.isSaveGenerateJobSeen({ id: 'job-stuck' }),
        false,
        'non-terminal job must NOT be marked seen on timeout fail-open so offline recovery still works if page closes',
    );
    assert.deepEqual(
        state.activeSaveGenerateCancelTarget,
        { id: 'job-stuck', chatId: 'chat-alice-1' },
        'native stop cancel target must stay active while the background job is still non-terminal',
    );
});

test('Issue #53: job reporting chatSaved=false immediately fails open to native /api/chats/save without waiting for terminal', async () => {
    const calls = [];
    const { saveGenerate } = await createSaveGenerateTestHarness({
        saveWaitTimeoutMs: 5000,
        pollIntervalMs: 50,
    });

    const state = {
        originalFetch: async url => {
            calls.push(String(url));
            if (String(url).endsWith('/events')) {
                const encoder = new TextEncoder();
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(encoder.encode('event: status\ndata: {"id":"job-unsaved","status":"streaming","chatSaved":false}\n\n'));
                        // Stream stays open; frontend should not wait once chatSaved === false is known.
                    },
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            }
            if (String(url) === '/api/chats/save') {
                return new Response(JSON.stringify({ ok: true, savedBy: 'native' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        },
        pendingJobs: [{
            id: 'job-unsaved',
            status: 'streaming',
            createdAt: Date.now(),
            consumed: false,
            save: { avatar_url: 'alice.png', file_name: 'chat-alice-1', ch_name: 'Alice', chatId: 'chat-alice-1' },
        }],
        localRequestGuards: new Map(),
        localRequestGuardSerial: 0,
    };

    const startedAt = Date.now();
    const response = await saveGenerate.maybeHandleSaveGenerateSaveRequest(state, '/api/chats/save', makeSaveInit());
    const elapsedMs = Date.now() - startedAt;

    assert.ok(response);
    const body = await response.json();
    assert.equal(body.savedBy, 'native');
    assert.ok(elapsedMs < 500, `expected immediate fail-open (<500ms), got ${elapsedMs}ms`);
    assert.equal(state.pendingJobs.length, 0);
    assert.equal(
        saveGenerate.isSaveGenerateJobSeen({ id: 'job-unsaved' }),
        false,
        'streaming job with chatSaved=false must NOT be marked seen before reaching a terminal status',
    );
});

test('Issue #53: normal completed+chatSaved=true job still skips duplicate native /api/chats/save', async () => {
    const calls = [];
    const { saveGenerate } = await createSaveGenerateTestHarness({
        saveWaitTimeoutMs: 500,
        pollIntervalMs: 20,
    });

    const state = {
        originalFetch: async url => {
            calls.push(String(url));
            if (String(url).endsWith('/events')) {
                const encoder = new TextEncoder();
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(encoder.encode('event: status\ndata: {"id":"job-saved","status":"saved","chatSaved":true}\n\n'));
                        controller.close();
                    },
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            }
            if (String(url) === '/api/chats/save') {
                throw new Error('native /api/chats/save should be skipped when backend already saved chat');
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        },
        pendingJobs: [{
            id: 'job-saved',
            status: 'streaming',
            createdAt: Date.now(),
            consumed: false,
            save: { avatar_url: 'alice.png', file_name: 'chat-alice-1', ch_name: 'Alice', chatId: 'chat-alice-1' },
        }],
        localRequestGuards: new Map(),
        localRequestGuardSerial: 0,
    };

    const response = await saveGenerate.maybeHandleSaveGenerateSaveRequest(state, '/api/chats/save', makeSaveInit());
    assert.ok(response);
    assert.equal(response.headers.get('X-Baibaoku-Save-Generate-Skipped'), 'true');
    const body = await response.json();
    assert.equal(body.skipped, true);
    assert.equal(body.jobId, 'job-saved');
    assert.equal(calls.includes('/api/chats/save'), false);
    assert.equal(state.pendingJobs.length, 0);
});

test('Issue #53: native /api/chats/save success clears older pending jobs for the same chat without touching other chats', async () => {
    const { saveGenerate } = await createSaveGenerateTestHarness({
        saveWaitTimeoutMs: 80,
        pollIntervalMs: 20,
    });

    const now = Date.now();
    const state = {
        originalFetch: async url => {
            if (String(url).endsWith('/events')) {
                return new Response(null, { status: 404 });
            }
            if (String(url).includes('/job-latest')) {
                return new Response(JSON.stringify({
                    ok: true,
                    data: { id: 'job-latest', status: 'completed', chatSaved: false },
                }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            if (String(url) === '/api/chats/save') {
                return new Response(JSON.stringify({ ok: true, savedBy: 'native' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        },
        pendingJobs: [
            {
                id: 'job-old-stuck-same-chat',
                status: 'streaming',
                createdAt: now - 5000,
                consumed: false,
                save: { avatar_url: 'alice.png', file_name: 'chat-alice-1', ch_name: 'Alice', chatId: 'chat-alice-1' },
            },
            {
                id: 'job-other-chat',
                status: 'streaming',
                createdAt: now - 4000,
                consumed: false,
                save: { avatar_url: 'bob.png', file_name: 'chat-bob-1', ch_name: 'Bob', chatId: 'chat-bob-1' },
            },
            {
                id: 'job-latest',
                status: 'streaming',
                createdAt: now - 1000,
                consumed: false,
                save: { avatar_url: 'alice.png', file_name: 'chat-alice-1', ch_name: 'Alice', chatId: 'chat-alice-1' },
            },
        ],
        localRequestGuards: new Map(),
        localRequestGuardSerial: 0,
    };

    const response = await saveGenerate.maybeHandleSaveGenerateSaveRequest(state, '/api/chats/save', makeSaveInit());
    assert.ok(response);
    const body = await response.json();
    assert.equal(body.savedBy, 'native');

    assert.deepEqual(
        state.pendingJobs.map(item => item.id),
        ['job-other-chat'],
        'older same-chat jobs must be consumed on native save success while other chats remain untouched',
    );
    assert.equal(
        saveGenerate.isSaveGenerateJobSeen({ id: 'job-latest' }),
        true,
        'terminal completed job should be marked seen once native save succeeds',
    );
    assert.equal(
        saveGenerate.isSaveGenerateJobSeen({ id: 'job-old-stuck-same-chat' }),
        false,
        'older non-terminal same-chat job is removed from pendingJobs without prematurely marking it seen',
    );
});

test('Issue #53: normal background recovery waitSaveGenerateJobTerminal still waits beyond save-wait timeout when called with default options', async () => {
    const { saveGenerate } = await createSaveGenerateTestHarness({
        saveWaitTimeoutMs: 40,
        pollIntervalMs: 15,
    });

    let pollCount = 0;
    const state = {
        originalFetch: async url => {
            if (String(url).endsWith('/events')) {
                return new Response(null, { status: 404 });
            }
            pollCount += 1;
            const status = pollCount >= 4 ? 'completed' : 'streaming';
            return new Response(JSON.stringify({
                ok: true,
                data: { id: 'job-bg-resume', status, chatSaved: false, resultText: 'done' },
            }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        },
    };

    const job = await saveGenerate.waitSaveGenerateJobTerminal(state, {
        id: 'job-bg-resume',
        status: 'streaming',
        createdAt: Date.now(),
    });
    assert.equal(job.status, 'completed', 'background recovery must still wait for full completion rather than timing out at save-wait threshold');
    assert.equal(job.resultText, 'done');
    assert.ok(pollCount >= 4);
});
