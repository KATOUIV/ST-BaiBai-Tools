import {
    characters,
    create_save,
    getCharacters,
    getRequestHeaders,
    menu_type,
    selectCharacterById,
    this_chid,
} from '@sillytavern/script';
import { writeExtensionField } from '@sillytavern/scripts/extensions';
import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '@sillytavern/scripts/popup';
import { getSanitizedFilename } from '@sillytavern/scripts/utils';
import {
    createNewWorldInfo,
    setWorldInfoButtonClass,
    world_names,
} from '@sillytavern/scripts/world-info';
import {
    CHAR_CREATE_LINK_WORLD_BUTTON_ID,
    LOG_PREFIX,
    WORLD_CHAR_LINK_FETCH_KEY,
    WORLD_CHAR_LINK_KEY,
    WORLD_CREATE_LINK_CHAR_BUTTON_ID,
} from './constants.js';
import { getFetchRequestMethod, getFetchRequestUrl } from './gzipHook.js';
import { extensionState, settings } from './state.js';
import { readFetchJsonBody } from './util.js';

const WORLD_CREATE_INTENT_WINDOW_MS = 60_000;
const AUTO_PROMPT_WAIT_TIMEOUT_MS = 6000;
const AUTO_PROMPT_POLL_INTERVAL_MS = 60;

function getWorldCharLinkState() {
    if (!extensionState[WORLD_CHAR_LINK_KEY] || typeof extensionState[WORLD_CHAR_LINK_KEY] !== 'object') {
        extensionState[WORLD_CHAR_LINK_KEY] = {
            enabled: false,
            busy: false,
            suppressDepth: 0,
            worldCreateIntentAt: 0,
            prompting: false,
            domRetryTimer: null,
            worldPopupObserver: null,
            worldCreateClickHandler: null,
            worldBtnClickHandler: null,
            charBtnClickHandler: null,
        };
    }
    return extensionState[WORLD_CHAR_LINK_KEY];
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeName(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function findMatchingCharacterIndicesByName(targetName) {
    const normalized = normalizeName(targetName);
    if (!normalized || !Array.isArray(characters)) {
        return [];
    }

    const lower = normalized.toLowerCase();
    const exact = [];
    const caseInsensitive = [];

    for (let i = 0; i < characters.length; i++) {
        const name = normalizeName(characters[i]?.name);
        if (!name) continue;
        if (name === normalized) {
            exact.push(i);
        } else if (name.toLowerCase() === lower) {
            caseInsensitive.push(i);
        }
    }

    return exact.length > 0 ? exact : caseInsensitive;
}

function findMatchingWorldName(targetName, sanitizedName = '') {
    const normalized = normalizeName(targetName);
    const normalizedSanitized = normalizeName(sanitizedName);
    if (!Array.isArray(world_names) || !world_names.length) {
        return null;
    }

    if (normalized && world_names.includes(normalized)) {
        return normalized;
    }
    if (normalizedSanitized && world_names.includes(normalizedSanitized)) {
        return normalizedSanitized;
    }

    const candidates = new Set([normalized.toLowerCase(), normalizedSanitized.toLowerCase()].filter(Boolean));
    for (const worldName of world_names) {
        if (typeof worldName === 'string' && candidates.has(worldName.toLowerCase())) {
            return worldName;
        }
    }

    return null;
}

function getCurrentSelectedWorldName() {
    const select = document.getElementById('world_editor_select');
    if (!(select instanceof HTMLSelectElement)) {
        return '';
    }

    const rawVal = select.value;
    if (rawVal === '') {
        return '';
    }

    const idx = Number(rawVal);
    if (Number.isInteger(idx) && idx >= 0 && idx < world_names.length) {
        return normalizeName(world_names[idx]);
    }

    return '';
}

function parseValidCharacterIndex(rawValue) {
    if (rawValue === null || rawValue === undefined || rawValue === '' || typeof rawValue === 'boolean') {
        return -1;
    }
    const parsed = Number(rawValue);
    if (!Number.isInteger(parsed) || parsed < 0 || !Array.isArray(characters) || !characters[parsed]) {
        return -1;
    }
    return parsed;
}

function getCurrentCharacterEditorContext() {
    const actionType = $('#form_create').attr('actiontype');
    if (actionType === 'createcharacter' || menu_type === 'create') {
        const name = normalizeName(String($('#character_name_pole').val() ?? create_save?.name ?? ''));
        const world = normalizeName(String($('#character_world').val() ?? create_save?.world ?? ''));
        return { mode: 'create', chid: -1, name, world, character: null };
    }

    const fromButton = parseValidCharacterIndex($('#set_character_world').data('chid'));
    const fromCurrent = parseValidCharacterIndex(this_chid);
    const fromAvatar = (() => {
        const avatarId = normalizeName(String($('#avatar_url_pole').val() ?? ''));
        return avatarId ? getCharacterIndexByAvatar(avatarId) : -1;
    })();
    const chid = fromButton >= 0 ? fromButton : (fromCurrent >= 0 ? fromCurrent : fromAvatar);

    const character = chid >= 0 ? characters[chid] : null;
    if (!character) {
        return null;
    }

    const name = normalizeName(character.name || character.data?.name || String($('#character_name_pole').val() ?? ''));
    const world = normalizeName(character.data?.extensions?.world || String($('#character_world').val() ?? ''));
    return { mode: 'edit', chid, name, world, character };
}

function getCharacterIndexByAvatar(avatarId) {
    if (!avatarId || !Array.isArray(characters)) {
        return -1;
    }
    return characters.findIndex(c => c?.avatar === avatarId);
}

async function waitForCondition(predicate, timeoutMs = AUTO_PROMPT_WAIT_TIMEOUT_MS) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const result = predicate();
            if (result) {
                return result;
            }
        } catch {
            // ignore transient state while ST finishes updating
        }
        await new Promise(resolve => setTimeout(resolve, AUTO_PROMPT_POLL_INTERVAL_MS));
    }
    return null;
}

async function safeGetSanitizedFilename(name) {
    try {
        const sanitized = await getSanitizedFilename(name);
        return normalizeName(sanitized) || normalizeName(name);
    } catch {
        return normalizeName(name);
    }
}

async function withAutoPromptSuppressed(state, fn) {
    state.suppressDepth = (state.suppressDepth || 0) + 1;
    try {
        return await fn();
    } finally {
        state.suppressDepth = Math.max(0, (state.suppressDepth || 1) - 1);
    }
}

async function bindPrimaryWorldToCharacter(chid, worldName) {
    const character = characters[chid];
    if (!character || !worldName) {
        return false;
    }

    await writeExtensionField(chid, 'world', worldName);

    const editorChid = parseValidCharacterIndex($('#set_character_world').data('chid'));
    const isEditingThisCharacter = $('#form_create').attr('actiontype') === 'editcharacter'
        && editorChid === Number(chid);

    if (isEditingThisCharacter) {
        $('#character_world').val(worldName);
        setWorldInfoButtonClass(chid, true);
    }

    return true;
}

async function createCharacterBoundToWorld(state, worldName) {
    const formData = new FormData();
    formData.append('ch_name', worldName);
    formData.append('world', worldName);
    formData.append('extensions', JSON.stringify({}));

    return await withAutoPromptSuppressed(state, async () => {
        const response = await fetch('/api/characters/create', {
            method: 'POST',
            headers: getRequestHeaders({ omitContentType: true }),
            body: formData,
            cache: 'no-cache',
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const avatarId = (await response.text()).trim();
        await getCharacters();
        return avatarId;
    });
}

async function createWorldBookSilently(state, worldName) {
    return await withAutoPromptSuppressed(state, async () => {
        const sanitized = await safeGetSanitizedFilename(worldName);
        const created = await createNewWorldInfo(sanitized, { interactive: false });
        if (!created) {
            return null;
        }
        return findMatchingWorldName(sanitized, worldName) || sanitized;
    });
}

async function confirmCreateOrBindCharacterForWorld(worldName, { autoPrompt = false } = {}) {
    const matchingIndices = findMatchingCharacterIndicesByName(worldName);
    const safeName = escapeHtml(worldName);

    if (matchingIndices.length > 0) {
        const existingChid = matchingIndices[0];
        const existingChar = characters[existingChid];
        const currentWorld = normalizeName(existingChar?.data?.extensions?.world);

        if (currentWorld === worldName) {
            if (!autoPrompt) {
                toastr.info(`同名角色卡「${worldName}」已绑定此世界书。`);
            }
            return { action: 'none' };
        }

        const extraHint = currentWorld
            ? `<p style="opacity:0.8;">该角色卡当前主要世界书为「${escapeHtml(currentWorld)}」，直接绑定将会替换为「${safeName}」。</p>`
            : '';

        const result = await callGenericPopup(
            `<h3>同名角色卡已存在</h3>
            <p>已存在名为「<b>${safeName}</b>」的角色卡。</p>
            ${extraHint}
            <p>要直接将其主要世界书绑定为「<b>${safeName}</b>」，还是再新建一张同名角色卡？</p>`,
            POPUP_TYPE.CONFIRM,
            '',
            {
                okButton: '直接绑定已有角色卡',
                cancelButton: '取消',
                customButtons: [
                    {
                        text: '新建同名角色卡并绑定',
                        result: POPUP_RESULT.CUSTOM1,
                    },
                ],
            },
        );

        if (result === POPUP_RESULT.AFFIRMATIVE || result === true) {
            return { action: 'bind-existing', chid: existingChid };
        }
        if (result === POPUP_RESULT.CUSTOM1) {
            return { action: 'create-new' };
        }
        return { action: 'none' };
    }

    const confirmed = await callGenericPopup(
        `<h3>${autoPrompt ? '创建同名角色卡并绑定？' : '一键创建同名角色卡并绑定'}</h3>
        <p>是否为世界书「<b>${safeName}</b>」创建同名角色卡，并将其主要世界书绑定为此世界书？</p>`,
        POPUP_TYPE.CONFIRM,
        '',
        {
            okButton: '创建并绑定',
            cancelButton: '不用了',
        },
    );

    return confirmed ? { action: 'create-new' } : { action: 'none' };
}

async function runCreateOrBindCharacterForWorld(state, worldName, { autoPrompt = false } = {}) {
    const normalized = normalizeName(worldName);
    if (!normalized) {
        if (!autoPrompt) {
            toastr.info('请先在下拉框中选择一个世界书。');
        }
        return;
    }

    if (state.busy) {
        return;
    }

    state.busy = true;
    try {
        const decision = await confirmCreateOrBindCharacterForWorld(normalized, { autoPrompt });
        if (decision.action === 'bind-existing') {
            await bindPrimaryWorldToCharacter(decision.chid, normalized);
            toastr.success(`已将角色卡「${characters[decision.chid]?.name || normalized}」的主要世界书绑定为「${normalized}」。`);
        } else if (decision.action === 'create-new') {
            const avatarId = await createCharacterBoundToWorld(state, normalized);
            const createdChid = getCharacterIndexByAvatar(avatarId);
            if (createdChid >= 0) {
                try {
                    await selectCharacterById(createdChid);
                } catch (selectError) {
                    console.warn(`${LOG_PREFIX} 自动跳转到新建角色卡聊天失败:`, selectError);
                }
            }
            toastr.success(`已创建同名角色卡「${normalized}」并绑定此世界书。`);
        }
    } catch (error) {
        console.error(`${LOG_PREFIX} 创建或绑定同名角色卡失败:`, error);
        toastr.error(`创建或绑定同名角色卡失败：${error?.message || error}`);
    } finally {
        state.busy = false;
    }
}

async function confirmCreateOrBindWorldForCharacter(charName, currentWorld, { autoPrompt = false } = {}) {
    const sanitized = await safeGetSanitizedFilename(charName);
    const existingWorld = findMatchingWorldName(charName, sanitized);
    const safeChar = escapeHtml(charName);

    if (existingWorld) {
        if (currentWorld === existingWorld) {
            if (!autoPrompt) {
                toastr.info(`角色卡「${charName}」已绑定同名世界书「${existingWorld}」。`);
            }
            return { action: 'none' };
        }

        const safeWorld = escapeHtml(existingWorld);
        const replaceHint = currentWorld
            ? `<p style="opacity:0.8;">当前已绑定主要世界书「${escapeHtml(currentWorld)}」，确认后将替换为「${safeWorld}」。</p>`
            : '';

        const confirmed = await callGenericPopup(
            `<h3>绑定已有同名世界书？</h3>
            <p>已存在同名世界书「<b>${safeWorld}</b>」，是否直接将其绑定为角色卡「<b>${safeChar}</b>」的主要世界书？</p>
            ${replaceHint}`,
            POPUP_TYPE.CONFIRM,
            '',
            {
                okButton: '直接绑定',
                cancelButton: '不用了',
            },
        );

        return confirmed ? { action: 'bind-existing', worldName: existingWorld } : { action: 'none' };
    }

    const safeTarget = escapeHtml(sanitized);
    const replaceHint = currentWorld
        ? `<p style="opacity:0.8;">当前已绑定主要世界书「${escapeHtml(currentWorld)}」，创建后将替换为「${safeTarget}」。</p>`
        : '';

    const confirmed = await callGenericPopup(
        `<h3>${autoPrompt ? '创建同名世界书并绑定？' : '一键创建同名世界书并绑定'}</h3>
        <p>是否为角色卡「<b>${safeChar}</b>」创建同名世界书「<b>${safeTarget}</b>」，并绑定为其主要世界书？</p>
        ${replaceHint}`,
        POPUP_TYPE.CONFIRM,
        '',
        {
            okButton: '创建并绑定',
            cancelButton: '不用了',
        },
    );

    return confirmed ? { action: 'create-new', worldName: sanitized } : { action: 'none' };
}

async function runCreateOrBindWorldForCharacter(state, target, { autoPrompt = false } = {}) {
    if (!target || !normalizeName(target.name)) {
        if (!autoPrompt) {
            toastr.info('请先填写或选择一个角色卡名称。');
        }
        return;
    }

    if (state.busy) {
        return;
    }

    const charName = normalizeName(target.name);
    const currentWorld = normalizeName(target.world);

    state.busy = true;
    try {
        const decision = await confirmCreateOrBindWorldForCharacter(charName, currentWorld, { autoPrompt });
        if (decision.action === 'none') {
            return;
        }

        let targetWorldName = decision.worldName;
        if (decision.action === 'create-new') {
            targetWorldName = await createWorldBookSilently(state, targetWorldName);
            if (!targetWorldName) {
                throw new Error('创建世界书未成功');
            }
        }

        if (target.mode === 'create') {
            $('#character_world').val(targetWorldName);
            if (create_save && typeof create_save === 'object') {
                create_save.world = targetWorldName;
            }
            setWorldInfoButtonClass(undefined, true);
            toastr.success(
                decision.action === 'create-new'
                    ? `已创建同名世界书「${targetWorldName}」并预绑定到当前新建角色卡。`
                    : `已将同名世界书「${targetWorldName}」预绑定到当前新建角色卡。`,
            );
            return;
        }

        await bindPrimaryWorldToCharacter(target.chid, targetWorldName);
        toastr.success(
            decision.action === 'create-new'
                ? `已创建同名世界书「${targetWorldName}」并绑定到角色卡「${charName}」。`
                : `已将同名世界书「${targetWorldName}」绑定到角色卡「${charName}」。`,
        );
    } catch (error) {
        console.error(`${LOG_PREFIX} 创建或绑定同名世界书失败:`, error);
        toastr.error(`创建或绑定同名世界书失败：${error?.message || error}`);
    } finally {
        state.busy = false;
    }
}

function getPathnameIfSameOrigin(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return '';
    }
    try {
        const url = new URL(rawUrl, location.href);
        return url.origin === location.origin ? url.pathname : '';
    } catch {
        return '';
    }
}

function isPlainEmptyWorldData(data) {
    if (!data || typeof data !== 'object' || !data.entries || typeof data.entries !== 'object') {
        return false;
    }
    return Object.keys(data.entries).length === 0;
}

function scheduleAutoPromptAfterWorldCreate(state, rawName, previousWorldSet) {
    if (!settings.worldCharQuickLinkEnabled || !state.enabled || state.prompting) {
        return;
    }

    state.prompting = true;
    void (async () => {
        try {
            const sanitized = await safeGetSanitizedFilename(rawName);
            // 等待酒馆 createNewWorldInfo 完成 updateWorldInfoList()
            const resolvedWorldName = await waitForCondition(() => {
                const matched = findMatchingWorldName(rawName, sanitized);
                if (matched) return matched;
                for (const name of world_names) {
                    if (!previousWorldSet.has(name)) {
                        return name;
                    }
                }
                return null;
            }, AUTO_PROMPT_WAIT_TIMEOUT_MS);

            const finalWorldName = resolvedWorldName || sanitized || rawName;
            if (!finalWorldName || !settings.worldCharQuickLinkEnabled || !state.enabled) {
                return;
            }

            await runCreateOrBindCharacterForWorld(state, finalWorldName, { autoPrompt: true });
        } catch (error) {
            console.debug(`${LOG_PREFIX} 新建世界书自动询问异常:`, error);
        } finally {
            state.prompting = false;
        }
    })();
}

function scheduleAutoPromptAfterCharacterCreate(state, avatarId, fallbackName, hadPreboundWorld) {
    if (!settings.worldCharQuickLinkEnabled || !state.enabled || state.prompting || hadPreboundWorld) {
        return;
    }

    state.prompting = true;
    void (async () => {
        try {
            // 等待酒馆 createOrEditCharacter 完成 getCharacters() 刷新
            const chid = await waitForCondition(() => {
                const idx = getCharacterIndexByAvatar(avatarId);
                return idx >= 0 ? idx : null;
            }, AUTO_PROMPT_WAIT_TIMEOUT_MS);

            if (chid === null || !settings.worldCharQuickLinkEnabled || !state.enabled) {
                return;
            }

            const character = characters[chid];
            const existingWorld = normalizeName(character?.data?.extensions?.world);
            if (existingWorld) {
                return;
            }

            const charName = normalizeName(character?.name || character?.data?.name || fallbackName);
            if (!charName) {
                return;
            }

            await runCreateOrBindWorldForCharacter(
                state,
                { mode: 'edit', chid, name: charName, world: '', character },
                { autoPrompt: true },
            );
        } catch (error) {
            console.debug(`${LOG_PREFIX} 创建角色卡自动询问异常:`, error);
        } finally {
            state.prompting = false;
        }
    })();
}

function installWorldCharLinkFetchHook(state) {
    const existing = globalThis[WORLD_CHAR_LINK_FETCH_KEY];
    if (existing?.wrappedFetch) {
        existing.state = state;
        return existing;
    }

    const originalFetch = globalThis.fetch;
    if (typeof originalFetch !== 'function') {
        return null;
    }

    const hook = {
        originalFetch,
        state,
        wrappedFetch: null,
    };

    hook.wrappedFetch = async function (input, init) {
        const currentState = hook.state;
        if (!settings.worldCharQuickLinkEnabled || !currentState?.enabled || currentState.suppressDepth > 0) {
            return hook.originalFetch(input, init);
        }

        const method = getFetchRequestMethod(input, init);
        const pathname = method === 'POST' ? getPathnameIfSameOrigin(getFetchRequestUrl(input)) : '';

        if (pathname === '/api/worldinfo/edit') {
            const recentCreateIntent = Date.now() - (currentState.worldCreateIntentAt || 0) <= WORLD_CREATE_INTENT_WINDOW_MS;
            const previousWorldSet = new Set(Array.isArray(world_names) ? world_names : []);
            const body = await readFetchJsonBody(input, init).catch(() => null);
            const rawName = normalizeName(body?.name);
            const isEmptyEntries = isPlainEmptyWorldData(body?.data);
            const isNewWorldName = Boolean(rawName) && !previousWorldSet.has(rawName);

            const response = await hook.originalFetch(input, init);

            // 仅在真正新建世界书时自动询问（排除编辑已有世界书、重命名/复制/导入带条目的世界书）
            if (response?.ok && rawName && isEmptyEntries && (recentCreateIntent || isNewWorldName)) {
                currentState.worldCreateIntentAt = 0;
                scheduleAutoPromptAfterWorldCreate(currentState, rawName, previousWorldSet);
            }
            return response;
        }

        if (pathname === '/api/characters/create') {
            let fallbackName = '';
            let hadPreboundWorld = false;
            try {
                const body = init?.body;
                if (body instanceof FormData) {
                    fallbackName = normalizeName(String(body.get('ch_name') ?? ''));
                    hadPreboundWorld = Boolean(normalizeName(String(body.get('world') ?? '')));
                }
            } catch {
                // ignore
            }

            const response = await hook.originalFetch(input, init);
            if (response?.ok && !hadPreboundWorld) {
                try {
                    const avatarId = (await response.clone().text()).trim();
                    if (avatarId) {
                        scheduleAutoPromptAfterCharacterCreate(currentState, avatarId, fallbackName, hadPreboundWorld);
                    }
                } catch {
                    // ignore
                }
            }
            return response;
        }

        return hook.originalFetch(input, init);
    };

    hook.wrappedFetch[WORLD_CHAR_LINK_FETCH_KEY] = true;
    globalThis[WORLD_CHAR_LINK_FETCH_KEY] = hook;
    globalThis.fetch = hook.wrappedFetch;
    return hook;
}

function ensureWorldCreateLinkCharButton(state) {
    if (!settings.worldCharQuickLinkEnabled || !state.enabled) {
        return false;
    }

    const anchor = document.getElementById('world_duplicate') || document.getElementById('world_popup_delete');
    if (!(anchor instanceof HTMLElement) || !anchor.parentElement) {
        return false;
    }

    let button = document.getElementById(WORLD_CREATE_LINK_CHAR_BUTTON_ID);
    if (!(button instanceof HTMLElement)) {
        button = document.createElement('div');
        button.id = WORLD_CREATE_LINK_CHAR_BUTTON_ID;
        button.className = 'menu_button fa-solid fa-user-plus interactable';
        button.setAttribute('tabindex', '0');
        button.setAttribute('role', 'button');
        button.title = '一键创建/绑定同名角色卡（设为主要世界书）';
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!settings.worldCharQuickLinkEnabled || !state.enabled) return;
            const worldName = getCurrentSelectedWorldName();
            void runCreateOrBindCharacterForWorld(state, worldName, { autoPrompt: false });
        });
    }

    // 紧跟在 #world_duplicate 之后（兼容桌面端原版与移动端「世界书新布局」重排）
    if (anchor.id === 'world_duplicate') {
        if (button.previousElementSibling !== anchor) {
            anchor.after(button);
        }
    } else if (button.nextElementSibling !== anchor) {
        anchor.before(button);
    }

    return true;
}

function ensureCharCreateLinkWorldButton(state) {
    if (!settings.worldCharQuickLinkEnabled || !state.enabled) {
        return false;
    }

    const worldButton = document.getElementById('world_button');
    if (!(worldButton instanceof HTMLElement) || !worldButton.parentElement) {
        return false;
    }

    let button = document.getElementById(CHAR_CREATE_LINK_WORLD_BUTTON_ID);
    if (!(button instanceof HTMLElement)) {
        button = document.createElement('div');
        button.id = CHAR_CREATE_LINK_WORLD_BUTTON_ID;
        button.className = 'menu_button fa-solid fa-book-medical interactable';
        button.setAttribute('tabindex', '0');
        button.setAttribute('role', 'button');
        button.title = '一键创建/绑定同名世界书（设为主要世界书）';
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!settings.worldCharQuickLinkEnabled || !state.enabled) return;
            const ctx = getCurrentCharacterEditorContext();
            void runCreateOrBindWorldForCharacter(state, ctx, { autoPrompt: false });
        });
    }

    if (button.previousElementSibling !== worldButton) {
        worldButton.after(button);
    }

    return true;
}

function ensureQuickLinkButtons(state) {
    const okWorld = ensureWorldCreateLinkCharButton(state);
    const okChar = ensureCharCreateLinkWorldButton(state);

    if ((!okWorld || !okChar) && !state.domRetryTimer && settings.worldCharQuickLinkEnabled && state.enabled) {
        state.domRetryTimer = setTimeout(() => {
            state.domRetryTimer = null;
            if (settings.worldCharQuickLinkEnabled && state.enabled) {
                ensureQuickLinkButtons(state);
            }
        }, 1000);
    }
}

function removeQuickLinkButtons() {
    document.getElementById(WORLD_CREATE_LINK_CHAR_BUTTON_ID)?.remove();
    document.getElementById(CHAR_CREATE_LINK_WORLD_BUTTON_ID)?.remove();
}

function installWorldCreateIntentListener(state) {
    if (state.worldCreateClickHandler) {
        return;
    }

    // 捕获阶段记录用户点击酒馆原生「新建世界书」按钮的时间戳，用于精准识别新建（包含覆盖重建）
    state.worldCreateClickHandler = (event) => {
        if (!settings.worldCharQuickLinkEnabled || !state.enabled) {
            return;
        }
        const target = event.target instanceof Element ? event.target.closest('#world_create_button') : null;
        if (target) {
            state.worldCreateIntentAt = Date.now();
        }
    };

    document.addEventListener('click', state.worldCreateClickHandler, true);
}

function installWorldPopupLayoutObserver(state) {
    if (state.worldPopupObserver) {
        return;
    }

    const popup = document.getElementById('world_popup');
    if (!(popup instanceof HTMLElement)) {
        return;
    }

    // 监听「世界书新布局」桌面/移动端头栏切换，确保快捷按钮不丢失且始终紧贴 #world_duplicate
    state.worldPopupObserver = new MutationObserver(() => {
        if (settings.worldCharQuickLinkEnabled && state.enabled) {
            ensureWorldCreateLinkCharButton(state);
        }
    });

    state.worldPopupObserver.observe(popup, {
        attributes: true,
        attributeFilter: ['data-bai-bai-world-info-popup-layout'],
    });
}

function applyWorldCharQuickLink() {
    if (settings.worldCharQuickLinkEnabled) {
        installWorldCharQuickLink();
    } else {
        restoreWorldCharQuickLink();
    }
}

function installWorldCharQuickLink() {
    const state = getWorldCharLinkState();
    state.enabled = true;

    installWorldCharLinkFetchHook(state);
    installWorldCreateIntentListener(state);
    ensureQuickLinkButtons(state);
    installWorldPopupLayoutObserver(state);
}

function restoreWorldCharQuickLink() {
    const state = getWorldCharLinkState();
    state.enabled = false;
    state.worldCreateIntentAt = 0;

    if (state.domRetryTimer) {
        clearTimeout(state.domRetryTimer);
        state.domRetryTimer = null;
    }

    state.worldPopupObserver?.disconnect();
    state.worldPopupObserver = null;

    if (state.worldCreateClickHandler) {
        document.removeEventListener('click', state.worldCreateClickHandler, true);
        state.worldCreateClickHandler = null;
    }

    removeQuickLinkButtons();
}

export {
    applyWorldCharQuickLink,
    findMatchingCharacterIndicesByName,
    findMatchingWorldName,
    getWorldCharLinkState,
    installWorldCharQuickLink,
    isPlainEmptyWorldData,
    restoreWorldCharQuickLink,
};
