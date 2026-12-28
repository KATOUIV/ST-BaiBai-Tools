import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { parse } from 'espree';
import * as chatConstants from '../src/chat/constants.js';

const presetConstantsMock = {
    LEFT_NAV_PANEL_SELECTOR: '#left-nav-panel',
    OPENAI_PRESET_EXPORT_SELECTOR: '#export_oai_preset',
    OPENAI_PRESET_UPDATE_SELECTOR: '#update_oai_preset',
    PRESET_EXPORT_PENDING_CHANGES_HANDLER_KEY: '__baiBaiToolkitPresetExportPendingChangesHandler',
    PRESET_PENDING_CHANGES_FOCUSOUT_CHECK_DELAY_MS: 20,
    PRESET_PENDING_CHANGES_LIFECYCLE_HANDLER_KEY: '__baiBaiToolkitPresetPendingChangesLifecycleHandler',
    PRESET_PENDING_CHANGES_VISIBILITY_CHECK_DELAY_MS: 50,
    PRESET_PENDING_CHANGES_VISIBILITY_FALLBACK_DELAY_MS: 500,
    PRESET_UPDATE_PENDING_CHANGES_HANDLER_KEY: '__baiBaiToolkitPresetUpdatePendingChangesHandler',
    PRESET_PROMPT_MANAGER_LIST_SELECTOR: '#completion_prompt_manager_list',
    PRESET_PROMPT_MANAGER_SAVE_SELECTOR: '#completion_prompt_manager_popup_entry_form_save',
    PRESET_SAVE_HANDLER_KEY: '__baiBaiToolkitPresetSaveHandler',
    PRESET_TOGGLE_HANDLER_KEY: '__baiBaiToolkitPresetToggleHandler',
    refreshPromptManagerTokensDebounced: () => {},
};

async function loadSourceModule(relativePath, mocks, context) {
    const code = await readFile(new URL(relativePath, import.meta.url), 'utf8');
    const imports = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }).body
        .filter(node => node.type === 'ImportDeclaration');

    const deps = new Map();
    const mod = new vm.SourceTextModule(code, {
        context,
        identifier: relativePath,
    });

    await mod.link(async specifier => {
        if (deps.has(specifier)) {
            return deps.get(specifier);
        }

        const mockExports = mocks[specifier];
        if (!mockExports) {
            throw new Error(`Unexpected import ${specifier} in ${relativePath}`);
        }

        const requestedNames = new Set(
            imports
                .filter(node => node.source.value === specifier)
                .flatMap(node => node.specifiers.map(s => (s.type === 'ImportNamespaceSpecifier' ? '*' : s.imported?.name || 'default'))),
        );
        const exportNames = Object.keys(mockExports);
        for (const name of requestedNames) {
            if (name !== '*' && !exportNames.includes(name)) {
                exportNames.push(name);
            }
        }

        const synth = new vm.SyntheticModule(exportNames, function () {
            for (const name of exportNames) {
                this.setExport(name, mockExports[name]);
            }
        }, { context, identifier: specifier });
        deps.set(specifier, synth);
        return synth;
    });

    await mod.evaluate();
    return mod.namespace;
}

function createMockElement(tagName = 'div', { id = '', className = '' } = {}) {
    const classes = new Set(className ? className.split(/\s+/).filter(Boolean) : []);
    const classMutations = [];
    const children = [];
    const attrs = new Map();
    const element = {
        tagName: tagName.toUpperCase(),
        id,
        parentElement: null,
        children,
        dataset: {},
        style: {
            properties: new Map(),
            setProperty(name, value) {
                this.properties.set(name, value);
            },
            removeProperty(name) {
                this.properties.delete(name);
            },
        },
        classMutations,
        get className() {
            return Array.from(classes).join(' ');
        },
        set className(value) {
            classes.clear();
            for (const token of String(value || '').split(/\s+/).filter(Boolean)) {
                classes.add(token);
            }
            classMutations.push({ op: 'className', value: this.className });
        },
        classList: {
            contains(token) {
                return classes.has(token);
            },
            add(...tokens) {
                for (const token of tokens) {
                    classes.add(token);
                }
                classMutations.push({ op: 'add', tokens });
            },
            remove(...tokens) {
                for (const token of tokens) {
                    classes.delete(token);
                }
                classMutations.push({ op: 'remove', tokens });
            },
            toggle(token, force) {
                const next = force === undefined ? !classes.has(token) : Boolean(force);
                if (next) {
                    classes.add(token);
                } else {
                    classes.delete(token);
                }
                classMutations.push({ op: 'toggle', token, force });
                return next;
            },
        },
        setAttribute(name, value) {
            attrs.set(name, String(value));
        },
        getAttribute(name) {
            return attrs.has(name) ? attrs.get(name) : null;
        },
        get lastElementChild() {
            return children.length ? children[children.length - 1] : null;
        },
        append(...nodes) {
            for (const node of nodes) {
                if (node.parentElement) {
                    const prevIdx = node.parentElement.children.indexOf(node);
                    if (prevIdx >= 0) {
                        node.parentElement.children.splice(prevIdx, 1);
                    }
                }
                node.parentElement = element;
                children.push(node);
            }
        },
        remove() {
            if (!element.parentElement) {
                return;
            }
            const idx = element.parentElement.children.indexOf(element);
            if (idx >= 0) {
                element.parentElement.children.splice(idx, 1);
            }
            element.parentElement = null;
        },
        querySelector(selector) {
            if (selector === `:scope > .${chatConstants.LONG_CHAT_DOM_RENDER_BOTTOM_ANCHOR_CLASS}`) {
                return children.find(child => child.classList.contains(chatConstants.LONG_CHAT_DOM_RENDER_BOTTOM_ANCHOR_CLASS)) || null;
            }
            return null;
        },
        querySelectorAll() {
            return [];
        },
        addEventListener() {},
        removeEventListener() {},
    };
    return element;
}

test('Issue #66: ensureLongChatDomRenderBottomAnchor and removeLongChatDomRenderBottomAnchor avoid redundant class mutations', async () => {
    class MockHTMLElement {}
    const makeEl = (tag, opts) => Object.setPrototypeOf(createMockElement(tag, opts), MockHTMLElement.prototype);
    const chat = makeEl('div', { id: 'chat' });
    const extensionState = {};
    const settings = {
        longChatDomRenderOptimizationEnabled: true,
        messageCompletionScrollToMiddleEnabled: true,
    };

    const context = vm.createContext({
        console,
        Map,
        Set,
        HTMLElement: MockHTMLElement,
        Element: MockHTMLElement,
        Node: MockHTMLElement,
        performance: { now: () => 1000 },
        window: { innerWidth: 400 },
        setTimeout,
        clearTimeout,
        requestAnimationFrame: cb => setTimeout(cb, 0),
        cancelAnimationFrame: id => clearTimeout(id),
        document: {
            head: { append() {} },
            createElement(tag) {
                return makeEl(tag);
            },
            getElementById() {
                return null;
            },
            querySelector(selector) {
                return selector === '#chat' ? chat : null;
            },
            querySelectorAll() {
                return [];
            },
        },
    });
    context.globalThis = context;

    const longChatRender = await loadSourceModule('../src/chat/longChatRender.js', {
        '@sillytavern/script': { event_types: {}, eventSource: { on() {}, removeListener() {} }, chat: [] },
        './constants.js': chatConstants,
        './state.js': {
            extensionState,
            settings,
            recordLongDomRefresh: null,
            shouldDebugLogLongDom: null,
        },
        './util.js': { isLongChatDomRenderOptimizedChat: () => true },
        './welcomeRecent.js': { isWelcomePageDisplayed: () => false },
    }, context);

    const stateA = {};
    const stateB = {};

    // First call adds the class once.
    longChatRender.ensureLongChatDomRenderBottomAnchor(chat, stateA);
    assert.equal(chat.classList.contains(chatConstants.LONG_CHAT_DOM_RENDER_BOTTOM_ANCHORED_CLASS), true);
    assert.equal(chat.classMutations.length, 1);

    // Repeated calls (e.g. 120ms polling or rAF settle loop) must NOT touch classList again.
    for (let i = 0; i < 10; i++) {
        longChatRender.ensureLongChatDomRenderBottomAnchor(chat, stateA);
    }
    assert.equal(chat.classMutations.length, 1);

    // Removing when another consumer still holds an active anchor keeps the class untouched.
    longChatRender.ensureLongChatDomRenderBottomAnchor(chat, stateB);
    assert.equal(chat.classMutations.length, 1);
    longChatRender.removeLongChatDomRenderBottomAnchor(stateA);
    assert.equal(chat.classList.contains(chatConstants.LONG_CHAT_DOM_RENDER_BOTTOM_ANCHORED_CLASS), true);
    assert.equal(chat.classMutations.length, 1);

    // Removing the last anchor removes the class once; repeated removes do NOT mutate classList again.
    longChatRender.removeLongChatDomRenderBottomAnchor(stateB);
    assert.equal(chat.classList.contains(chatConstants.LONG_CHAT_DOM_RENDER_BOTTOM_ANCHORED_CLASS), false);
    assert.equal(chat.classMutations.length, 2);

    longChatRender.removeLongChatDomRenderBottomAnchor(stateB);
    longChatRender.removeLongChatDomRenderBottomAnchor(stateA);
    assert.equal(chat.classMutations.length, 2);
});

test('Issue #66: completionScroll clears anchor timer and bottom anchor on CHAT_CHANGED', async () => {
    class MockHTMLElement {}
    const makeEl = (tag, opts) => Object.setPrototypeOf(createMockElement(tag, opts), MockHTMLElement.prototype);
    const chat = makeEl('div', { id: 'chat' });
    const listeners = new Map();
    const eventSource = {
        on(type, fn) {
            if (!listeners.has(type)) {
                listeners.set(type, []);
            }
            listeners.get(type).push(fn);
        },
        removeListener(type, fn) {
            const list = listeners.get(type);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        emit(type, ...args) {
            for (const fn of [...(listeners.get(type) || [])]) {
                fn(...args);
            }
        },
    };
    const event_types = {
        GENERATION_STARTED: 'generation_started',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        GENERATION_STOPPED: 'generation_stopped',
        GENERATION_ENDED: 'generation_ended',
        CHAT_CHANGED: 'chat_changed',
    };

    const extensionState = {};
    const settings = { messageCompletionScrollToMiddleEnabled: true };
    let removeCalls = 0;
    let ensureCalls = 0;
    let nextTimerId = 1;
    const activeTimers = new Set();

    const context = vm.createContext({
        console,
        Map,
        Set,
        HTMLElement: MockHTMLElement,
        Element: MockHTMLElement,
        Node: MockHTMLElement,
        performance: { now: () => 1000 },
        setTimeout: () => {
            const id = nextTimerId++;
            activeTimers.add(id);
            return id;
        },
        clearTimeout: id => {
            activeTimers.delete(id);
        },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        document: {
            querySelector(selector) {
                return selector === '#chat' ? chat : null;
            },
        },
    });
    context.globalThis = context;

    const completionScroll = await loadSourceModule('../src/chat/completionScroll.js', {
        '@sillytavern/script': { event_types, eventSource },
        './constants.js': chatConstants,
        './longChatRender.js': {
            applyLongChatDomRenderOptimizationStyle: () => {},
            ensureLongChatDomRenderBottomAnchor: () => { ensureCalls += 1; },
            getLongChatDomRenderLatestMessageElement: () => null,
            getLongChatDomRenderLatestMessageStartScrollTop: () => 0,
            isLongChatDomRenderAtBottom: () => true,
            removeLongChatDomRenderBottomAnchor: () => { removeCalls += 1; },
        },
        './state.js': { extensionState, settings },
        './welcomeRecent.js': { isWelcomePageDisplayed: () => false },
    }, context);

    completionScroll.installMessageCompletionScrollToMiddle();
    eventSource.emit(event_types.GENERATION_STARTED);
    const state = completionScroll.getMessageCompletionScrollState();
    assert.equal(state.generationActive, true);
    assert.equal(ensureCalls, 1);
    assert.equal(activeTimers.size, 1);

    // Switching chats before GENERATION_ENDED must stop the 120ms anchor loop and clean up.
    eventSource.emit(event_types.CHAT_CHANGED);
    assert.equal(state.generationActive, false);
    assert.equal(state.shouldScroll, false);
    assert.equal(state.anchorTimer, null);
    assert.equal(activeTimers.size, 0);
    assert.equal(removeCalls, 1);
});

test('Issue #65: pending service save flush does not overwrite newly appended prompt_order entries', async () => {
    const extensionState = {};
    const settings = {
        presetToggleOptimizationEnabled: false,
        presetAutoSaveAfterPromptEditEnabled: false,
    };
    const oai_settings = {
        preset_settings_openai: 'TestPreset',
        prompts: [{ identifier: 'main', name: 'Main' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        extensions: {},
    };
    const promptManager = {
        serviceSettings: oai_settings,
        activeCharacter: { id: 100001 },
        containerElement: null,
        getPromptById(id) {
            return oai_settings.prompts.find(p => p.identifier === id) || null;
        },
        getPromptOrderForCharacter() {
            return oai_settings.prompt_order[0].order;
        },
    };
    const vueManagerState = {
        state: null,
        saveFrame: null,
        saveTimer: null,
        pendingOrderSave: false,
        pendingServiceSettingsSave: false,
        pendingGroupSettingsSave: false,
        pendingChangesSavePromise: null,
        pendingChangesSaveInFlight: false,
        pendingPresetPromptServiceSaves: null,
        pendingPresetPromptGroupSaves: null,
        pendingOpenAiPresetSaves: null,
        presetPromptSaveRevisions: null,
        nextPresetPromptSaveRevision: 0,
        openAiPresetSaveRequestStates: null,
        pendingVisibilityTimer: null,
        pendingVisibilityObserver: null,
    };

    let saveSettingsCalls = 0;
    const context = vm.createContext({
        console,
        Map,
        Set,
        Date,
        structuredClone: globalThis.structuredClone,
        setTimeout,
        clearTimeout,
        HTMLElement: class HTMLElement {},
        Element: class Element {},
        Node: class Node {},
        toastr: { success() {}, error() {}, warning() {}, info() {} },
        window: { addEventListener() {} },
        document: {
            visibilityState: 'visible',
            activeElement: null,
            addEventListener() {},
            querySelector() {
                return null;
            },
        },
    });
    context.globalThis = context;

    const pendingChanges = await loadSourceModule('../src/preset/pendingChanges.js', {
        '@sillytavern/script': {
            getRequestHeaders: () => ({}),
            saveSettings: async () => { saveSettingsCalls += 1; },
        },
        '@sillytavern/scripts/i18n': { t: strings => strings[0] },
        '@sillytavern/scripts/openai': {
            oai_settings,
            openai_setting_names: {},
            openai_settings: [],
            promptManager,
            settingsToUpdate: {
                prompts: ['', 'prompts'],
                prompt_order: ['', 'prompt_order'],
                extensions: ['', 'extensions'],
            },
        },
        '@sillytavern/scripts/popup': { callGenericPopup: async () => false, POPUP_TYPE: { CONFIRM: 1 } },
        '@sillytavern/scripts/preset-manager': { getPresetManager: () => null },
        './autoBackup.js': {
            finishOpenAiPresetRenameSaveGateAfterFinalSave: async () => {},
            flushPresetRenameBackup: () => {},
            getOpenAiPresetRenameSaveGate: () => null,
            getOpenAiPresetSaveStateName: name => name,
            isOpenAiPresetRenameSaveGateActive: () => false,
            isPresetRenameInProgress: () => false,
        },
        './constants.js': presetConstantsMock,
        './dragCustom.js': { isPromptManagerReadyForCustomDrag: () => false },
        './groupState.js': {
            applyPresetPromptGroupExtensionPayloadToMemory: () => {},
            getCurrentPresetPromptGroupExtensionPayload: () => null,
            getPresetPromptGroupRuntimePresetName: () => oai_settings.preset_settings_openai,
            getPresetPromptGroupState: () => ({ groups: [], prompts: {} }),
            normalizePresetPromptGroupState: () => {},
            savePresetPromptGroupSettings: () => {},
        },
        './saveToggle.js': {
            triggerOpenAiPresetUpdateAndWait: async () => {},
            waitForOpenAiPresetUpdateRequest: async () => false,
        },
        './state.js': { LOG_PREFIX: '[test]', extensionState, settings },
        './util.js': { areStringArraysEqual: () => true },
        './vueList.js': { getPresetVuePromptListManagerState: () => vueManagerState },
        './vueModel.js': {
            getPresetVuePromptFlatIds: () => [],
            getPresetVuePromptItemsFromModel: () => [],
            sanitizePresetVuePromptListModel: () => {},
        },
    }, context);

    // Step 1: User creates Prompt A and triggers pending service save BEFORE appending A to prompt_order.
    oai_settings.prompts.push({ identifier: 'prompt-a', name: 'Prompt A' });
    pendingChanges.markPresetPromptServiceSettingsSavePending();

    // Step 2: User appends Prompt A via native PromptManager footer dropdown into live prompt_order.
    oai_settings.prompt_order[0].order.unshift({ identifier: 'prompt-a', enabled: false });

    // Step 3: Pending changes flush runs (e.g. when opening popup for Prompt B or focus leaving panel).
    await pendingChanges.flushPendingPresetPromptChanges({ includeOpenAiPresetSaves: false });

    assert.equal(saveSettingsCalls, 1);
    assert.deepEqual(
        oai_settings.prompt_order[0].order.map(entry => entry.identifier),
        ['prompt-a', 'main'],
        'Prompt A appended after markPresetPromptServiceSettingsSavePending must NOT be rolled back',
    );
});

test('Issue #65: saveToggle does not queue spurious pending save when native ST handles new prompt or toggle optimization is off', async () => {
    class MockElement {
        constructor(dataset = {}) {
            this.dataset = dataset;
        }
        closest(selector) {
            return selector === presetConstantsMock.PRESET_PROMPT_MANAGER_SAVE_SELECTOR ? this : null;
        }
    }

    const extensionState = {};
    const settings = {
        presetToggleOptimizationEnabled: false,
        presetAutoSaveAfterPromptEditEnabled: false,
    };
    const oai_settings = { preset_settings_openai: 'TestPreset' };
    const promptManager = {
        getPromptById: () => null,
        updatePromptWithPromptEditForm: () => {},
    };

    let markServicePendingCalls = 0;
    let markPresetPendingCalls = 0;
    let flushPresetCalls = 0;

    const context = vm.createContext({
        console,
        Element: MockElement,
        setTimeout,
        clearTimeout,
        document: { addEventListener() {} },
    });
    context.globalThis = context;

    const saveToggle = await loadSourceModule('../src/preset/saveToggle.js', {
        '@sillytavern/scripts/openai': { oai_settings, promptManager },
        '@sillytavern/scripts/PromptManager': { INJECTION_POSITION: { ABSOLUTE: 1 } },
        './codeMirror.js': { flushPresetPromptCodeMirrorEditor: () => {} },
        './constants.js': presetConstantsMock,
        './pendingChanges.js': {
            flushPendingPresetPromptChanges: async () => { flushPresetCalls += 1; },
            getChatCompletionPresetFromSettings: () => ({}),
            getPresetPromptSaveRevision: () => 1,
            markOpenAiPresetSavePending: () => { markPresetPendingCalls += 1; },
            markPresetPromptServiceSettingsSavePending: () => { markServicePendingCalls += 1; },
            saveOpenAiPresetSnapshot: async () => {},
            syncOpenAiPromptManagerStateToSettings: () => false,
            updatePresetVuePromptItemEnabled: () => false,
        },
        './state.js': { LOG_PREFIX: '[test]', extensionState, settings },
        './switchFast.js': { updatePresetEffectiveTokenHeaderDisplay: () => {} },
        './util.js': { isPresetGroupingEnabled: () => false },
        './vueList.js': {
            isPresetVuePromptListManagerActive: () => false,
            markPresetVuePromptListSyncSignatureCurrent: () => false,
        },
    }, context);

    // Case 1: toggle optimization OFF + auto-save OFF -> native ST handles save, plugin queues nothing.
    saveToggle.handlePresetPromptSaveClick({ target: new MockElement({ pmPrompt: 'prompt-a' }) });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(markServicePendingCalls, 0);
    assert.equal(markPresetPendingCalls, 0);
    assert.equal(flushPresetCalls, 0);

    // Case 2: toggle optimization ON + new prompt (getPromptById returns null) + auto-save OFF -> native ST handles creation, plugin queues nothing.
    settings.presetToggleOptimizationEnabled = true;
    saveToggle.handlePresetPromptSaveClick({ target: new MockElement({ pmPrompt: 'prompt-new' }) });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(markServicePendingCalls, 0);
    assert.equal(markPresetPendingCalls, 0);
    assert.equal(flushPresetCalls, 0);

    // Case 3: auto-save ON + new prompt -> plugin still triggers auto-save preset after native creation.
    settings.presetAutoSaveAfterPromptEditEnabled = true;
    saveToggle.handlePresetPromptSaveClick({ target: new MockElement({ pmPrompt: 'prompt-new-2' }) });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(markServicePendingCalls, 1);
    assert.equal(markPresetPendingCalls, 1);
    assert.equal(flushPresetCalls, 1);
});
