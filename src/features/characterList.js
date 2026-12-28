import { event_types, eventSource } from '@sillytavern/script';
import { AVATAR_LAZY_LOAD_APPEND_TARGET_SELECTOR, AVATAR_LAZY_LOAD_NATIVE_APPEND_TARGET_SELECTOR, AVATAR_LAZY_LOAD_RELATIVE_SELECTOR, AVATAR_LAZY_LOAD_SELECTOR, CHARACTER_LIST_AVATAR_LAZY_LOAD_KEY, CHARACTER_LIST_AVATAR_LAZY_LOAD_STYLE_ID, CHARACTER_LIST_DRAWER_SELECTOR, CHARACTER_LIST_HOTSWAP_SELECTOR, CHARACTER_LIST_ITEM_SELECTOR, CHARACTER_LIST_LAZY_AVATAR_LOADED_CLASS, CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS, CHARACTER_LIST_LAZY_AVATAR_PLACEHOLDER_SRC, CHARACTER_LIST_LAZY_AVATAR_ROOT_MARGIN, CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS, CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY, CHARACTER_LIST_OPEN_DEFERRED_ATTR, CHARACTER_LIST_OPEN_OPTIMIZATION_KEY, CHARACTER_LIST_OPEN_OPTIMIZATION_STYLE_ID, CHARACTER_LIST_SELECTOR, CHARACTER_SEARCH_OPTIMIZATION_KEY, LOG_PREFIX, PERSONA_LIST_SELECTOR, WELCOME_RECENT_CHAT_SELECTOR } from './constants.js';
import { extensionState, settings } from './state.js';
import { toKebabCase } from './util.js';

function applyCharacterSearchInputOptimization() {
    const state = extensionState[CHARACTER_SEARCH_OPTIMIZATION_KEY] || {
        installed: false,
        isComposing: false,
        debounceTimer: null,
    };
    extensionState[CHARACTER_SEARCH_OPTIMIZATION_KEY] = state;

    // Retry finding the input if it's not available immediately (e.g. ST not fully initialized)
    const originalInput = document.getElementById('character_search_bar');
    if (!originalInput) {
        if (!state.retryTimer) {
            state.retryTimer = setTimeout(() => {
                state.retryTimer = null;
                applyCharacterSearchInputOptimization();
            }, 1000);
        }
        return;
    }

    if (settings.characterSearchInputOptimizationEnabled) {
        if (!state.installed) {
            installCharacterSearchInputOptimization(state, originalInput);
        }
    } else {
        if (state.installed) {
            removeCharacterSearchInputOptimization(state, originalInput);
        }
    }
}

function installCharacterSearchInputOptimization(state, originalInput) {
    if (state.installed) return;

    state.installed = true;
    state.isComposing = false;
    state.isBypassingSync = false;

    state.compositionStartHandler = (e) => {
        if (e.target === originalInput) {
            state.isComposing = true;
        }
    };

    state.compositionEndHandler = (e) => {
        if (e.target === originalInput) {
            state.isComposing = false;
            triggerCharacterSearch(state, originalInput);
        }
    };

    state.inputCaptureHandler = (e) => {
        if (e.target !== originalInput) return;

        // If we fired this event intentionally, let it pass to ST's handler
        if (state.isBypassingSync) return;

        // If this event was not triggered by user interaction (e.g. ST clears input using val('').trigger('input'))
        // we should let it pass immediately, so other UI logic isn't artificially delayed by 300ms.
        if (!e.isTrusted) return;

        // Otherwise intercept and stop it
        e.stopImmediatePropagation();
        e.stopPropagation();

        if (!state.isComposing) {
            triggerCharacterSearch(state, originalInput);
        }
    };

    // We must use capture: true to intercept the events before ST's jQuery listeners get them
    originalInput.addEventListener('compositionstart', state.compositionStartHandler, true);
    originalInput.addEventListener('compositionend', state.compositionEndHandler, true);
    originalInput.addEventListener('input', state.inputCaptureHandler, true);
}

function triggerCharacterSearch(state, originalInput, timeout = 300) {
    clearTimeout(state.debounceTimer);

    state.debounceTimer = setTimeout(() => {
        if (!state.installed) return;

        // Fire a synthetic input event that our capture handler will let through
        state.isBypassingSync = true;

        if (window.jQuery) {
            window.jQuery(originalInput).trigger('input');
        } else {
            originalInput.dispatchEvent(new Event('input', { bubbles: true }));
        }

        state.isBypassingSync = false;
    }, timeout);
}

function removeCharacterSearchInputOptimization(state, originalInput) {
    if (state.retryTimer) {
        clearTimeout(state.retryTimer);
        state.retryTimer = null;
    }

    if (!state.installed) return;

    originalInput.removeEventListener('compositionstart', state.compositionStartHandler, true);
    originalInput.removeEventListener('compositionend', state.compositionEndHandler, true);
    originalInput.removeEventListener('input', state.inputCaptureHandler, true);

    clearTimeout(state.debounceTimer);

    state.installed = false;
}

function getCharacterListAvatarLazyLoadState() {
    if (!extensionState[CHARACTER_LIST_AVATAR_LAZY_LOAD_KEY] || typeof extensionState[CHARACTER_LIST_AVATAR_LAZY_LOAD_KEY] !== 'object') {
        extensionState[CHARACTER_LIST_AVATAR_LAZY_LOAD_KEY] = {};
    }

    return extensionState[CHARACTER_LIST_AVATAR_LAZY_LOAD_KEY];
}

function applyCharacterListAvatarLazyLoadOptimization() {
    if (settings.characterListAvatarLazyLoadEnabled) {
        installCharacterListAvatarLazyLoadOptimization();
    } else {
        restoreCharacterListAvatarLazyLoadOptimization();
    }
}

function installCharacterListAvatarLazyLoadOptimization() {
    const state = getCharacterListAvatarLazyLoadState();
    state.enabled = true;

    installCharacterListAvatarLazyLoadStyle();

    if (typeof IntersectionObserver !== 'function') {
        applyNativeCharacterListImageHints();
        console.warn(`${LOG_PREFIX} IntersectionObserver is unavailable; character list avatar lazy loading fell back to native image hints`);
        return;
    }

    installCharacterListAvatarIntersectionObserver(state);
    installCharacterListAvatarAppendPatch(state);
    installCharacterListAvatarNativeAppendPatch(state);
    installCharacterListAvatarMutationObserver(state);
    installCharacterListAvatarPageLoadedHandler(state);
    scheduleProcessCharacterListAvatars(state);
}

function restoreCharacterListAvatarLazyLoadOptimization() {
    const state = getCharacterListAvatarLazyLoadState();
    state.enabled = false;

    if (state.processTimer) {
        clearTimeout(state.processTimer);
        state.processTimer = null;
    }

    state.mutationObserver?.disconnect();
    state.mutationObserver = null;
    state.intersectionObserver?.disconnect();
    state.intersectionObserver = null;

    if (state.characterPageLoadedHandler) {
        eventSource.removeListener?.(event_types.CHARACTER_PAGE_LOADED, state.characterPageLoadedHandler);
        state.characterPageLoadedHandler = null;
    }

    restoreCharacterListAvatarAppendPatch(state);
    restoreCharacterListAvatarNativeAppendPatch(state);
    restorePendingCharacterListAvatars();
    removeCharacterListAvatarLazyLoadStyle();
}

function installCharacterListAvatarAppendPatch(state) {
    const originalAppend = globalThis.jQuery?.fn?.append;

    if (typeof originalAppend !== 'function' || state.patchedAppend === originalAppend) {
        return;
    }

    if (state.patchedAppend && globalThis.jQuery.fn.append === state.patchedAppend) {
        return;
    }

    function patchedAppend(...args) {
        if (settings.characterListAvatarLazyLoadEnabled && shouldPrepareCharacterListAppend(this)) {
            prepareCharacterListAvatarAppendArguments(args, state);
        }

        const result = originalAppend.apply(this, args);

        if (settings.characterListAvatarLazyLoadEnabled && shouldPrepareCharacterListAppend(this)) {
            scheduleProcessCharacterListAvatars(state);
        }

        return result;
    }

    patchedAppend.__baiBaiToolkitCharacterListAvatarLazyLoadPatched = true;
    patchedAppend.__baiBaiToolkitOriginalAppend = originalAppend;
    Object.assign(patchedAppend, originalAppend);

    state.originalAppend = originalAppend;
    state.patchedAppend = patchedAppend;
    globalThis.jQuery.fn.append = patchedAppend;
}

function restoreCharacterListAvatarAppendPatch(state) {
    if (!state.patchedAppend || !globalThis.jQuery?.fn) {
        return;
    }

    if (globalThis.jQuery.fn.append === state.patchedAppend && typeof state.originalAppend === 'function') {
        globalThis.jQuery.fn.append = state.originalAppend;
    }

    state.originalAppend = null;
    state.patchedAppend = null;
}

function installCharacterListAvatarNativeAppendPatch(state) {
    const originalAppend = typeof Element !== 'undefined' ? Element.prototype.append : null;

    if (typeof originalAppend !== 'function' || state.patchedNativeAppend === originalAppend) {
        return;
    }

    if (state.patchedNativeAppend && Element.prototype.append === state.patchedNativeAppend) {
        return;
    }

    function patchedNativeAppend(...args) {
        if (settings.characterListAvatarLazyLoadEnabled && shouldPrepareCharacterListNativeAppend(this)) {
            prepareCharacterListAvatarAppendArguments(args, state);
        }

        const result = originalAppend.apply(this, args);

        if (settings.characterListAvatarLazyLoadEnabled && shouldPrepareCharacterListNativeAppend(this)) {
            scheduleProcessCharacterListAvatars(state);
        }

        return result;
    }

    patchedNativeAppend.__baiBaiToolkitCharacterListAvatarLazyLoadPatched = true;
    patchedNativeAppend.__baiBaiToolkitOriginalAppend = originalAppend;

    state.originalNativeAppend = originalAppend;
    state.patchedNativeAppend = patchedNativeAppend;
    Element.prototype.append = patchedNativeAppend;
}

function restoreCharacterListAvatarNativeAppendPatch(state) {
    if (!state.patchedNativeAppend || typeof Element === 'undefined') {
        return;
    }

    if (Element.prototype.append === state.patchedNativeAppend && typeof state.originalNativeAppend === 'function') {
        Element.prototype.append = state.originalNativeAppend;
    }

    state.originalNativeAppend = null;
    state.patchedNativeAppend = null;
}

function shouldPrepareCharacterListAppend(targets) {
    if (!targets || typeof targets.length !== 'number') {
        return false;
    }

    for (const target of targets) {
        if (target instanceof Element && target.matches(AVATAR_LAZY_LOAD_APPEND_TARGET_SELECTOR)) {
            return true;
        }
    }

    return false;
}

function shouldPrepareCharacterListNativeAppend(target) {
    return target instanceof Element && target.matches(AVATAR_LAZY_LOAD_NATIVE_APPEND_TARGET_SELECTOR);
}

function prepareCharacterListAvatarAppendArguments(args, state) {
    for (const arg of args) {
        prepareCharacterListAvatarAppendArgument(arg, state);
    }
}

function prepareCharacterListAvatarAppendArgument(arg, state) {
    if (!arg) {
        return;
    }

    if (arg instanceof Node) {
        deferCharacterListAvatarNode(arg, state, { requireListContainer: false, observe: false });
        return;
    }

    if (arg.jquery && typeof arg.each === 'function') {
        arg.each((_, element) => {
            if (element instanceof Node) {
                deferCharacterListAvatarNode(element, state, { requireListContainer: false, observe: false });
            }
        });
        return;
    }

    if (Array.isArray(arg)) {
        for (const item of arg) {
            prepareCharacterListAvatarAppendArgument(item, state);
        }
    }
}

function installCharacterListAvatarMutationObserver(state) {
    if (state.mutationObserver) {
        return;
    }

    const root = document.body || document.documentElement;

    if (!root) {
        return;
    }

    state.mutationObserver = new MutationObserver((mutations) => {
        if (!settings.characterListAvatarLazyLoadEnabled || !state.enabled) {
            return;
        }

        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                deferCharacterListAvatarNode(node, state);
            }
        }
    });

    state.mutationObserver.observe(root, { childList: true, subtree: true });
}

function installCharacterListAvatarPageLoadedHandler(state) {
    if (state.characterPageLoadedHandler) {
        return;
    }

    state.characterPageLoadedHandler = () => scheduleProcessCharacterListAvatars(state);
    eventSource.on(event_types.CHARACTER_PAGE_LOADED, state.characterPageLoadedHandler);
}

function installCharacterListAvatarIntersectionObserver(state) {
    if (state.intersectionObserver) {
        return;
    }

    state.intersectionObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (entry.isIntersecting || entry.intersectionRatio > 0) {
                loadCharacterListAvatar(entry.target, state);
            }
        }
    }, {
        root: null,
        rootMargin: CHARACTER_LIST_LAZY_AVATAR_ROOT_MARGIN,
        threshold: 0,
    });
}

function scheduleProcessCharacterListAvatars(state) {
    // 角色列表渲染期间本函数被逐条 append 高频调用;定时器已挂就直接合并,
    // 避免每条都 clearTimeout+setTimeout 的重排开销。
    if (state.processTimer) {
        return;
    }

    // 主题切换窗口内 class/节点风暴会反复触发本调度;推迟到窗口结束后合并为一次全扫。
    const themeGuard = extensionState.themeApplyReflowGuard;
    const themeWindowRemaining = themeGuard ? themeGuard.windowUntil - Date.now() : 0;
    const delay = themeWindowRemaining > 0 ? themeWindowRemaining : 0;

    state.processTimer = setTimeout(() => {
        state.processTimer = null;
        processCharacterListAvatars(state);
    }, delay);
}

function processCharacterListAvatars(state) {
    if (!settings.characterListAvatarLazyLoadEnabled || !state.enabled) {
        return;
    }

    if (typeof IntersectionObserver !== 'function') {
        applyNativeCharacterListImageHints();
        return;
    }

    if (!state.intersectionObserver) {
        installCharacterListAvatarIntersectionObserver(state);
    }

    document.querySelectorAll(AVATAR_LAZY_LOAD_SELECTOR).forEach(img => {
        deferCharacterListAvatarImage(img, state, { requireListContainer: true, observe: true });
    });
}

function deferCharacterListAvatarNode(node, state, { requireListContainer = true, observe = true } = {}) {
    if (!(node instanceof Element)) {
        return;
    }

    if (node instanceof HTMLImageElement) {
        deferCharacterListAvatarImage(node, state, { requireListContainer, observe });
    }

    const selector = requireListContainer ? AVATAR_LAZY_LOAD_SELECTOR : AVATAR_LAZY_LOAD_RELATIVE_SELECTOR;
    node.querySelectorAll?.(selector).forEach(img => {
        deferCharacterListAvatarImage(img, state, { requireListContainer, observe });
    });
}

function deferCharacterListAvatarImage(img, state, { requireListContainer = true, observe = true } = {}) {
    if (!(img instanceof HTMLImageElement)) {
        return;
    }

    if (requireListContainer && !img.matches(AVATAR_LAZY_LOAD_SELECTOR)) {
        return;
    }

    if (!requireListContainer && !img.matches(AVATAR_LAZY_LOAD_RELATIVE_SELECTOR)) {
        return;
    }

    const pendingSrc = img.dataset[CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY];

    if (pendingSrc) {
        observeCharacterListAvatar(img, state, observe);
        return;
    }

    const src = img.getAttribute('src') || '';

    if (!isCharacterListAvatarThumbnailUrl(src)) {
        applyCharacterListImageHints(img);
        return;
    }

    img.dataset[CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY] = src;
    img.setAttribute('src', CHARACTER_LIST_LAZY_AVATAR_PLACEHOLDER_SRC);
    img.classList.add(CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS);
    img.classList.remove(CHARACTER_LIST_LAZY_AVATAR_LOADED_CLASS);
    img.closest('.avatar')?.classList.add(CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS);
    applyCharacterListImageHints(img);
    observeCharacterListAvatar(img, state, observe);
}

function observeCharacterListAvatar(img, state, observe) {
    if (!observe || !state?.intersectionObserver || !document.documentElement.contains(img)) {
        return;
    }

    state.intersectionObserver.observe(img);
}

function loadCharacterListAvatar(target, state = getCharacterListAvatarLazyLoadState()) {
    if (!(target instanceof HTMLImageElement)) {
        return;
    }

    const src = target.dataset[CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY];

    if (!src) {
        state?.intersectionObserver?.unobserve(target);
        return;
    }

    state?.intersectionObserver?.unobserve(target);
    target.dataset[CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY] = '';
    delete target.dataset[CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY];
    target.classList.remove(CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS);
    target.classList.add(CHARACTER_LIST_LAZY_AVATAR_LOADED_CLASS);
    target.closest('.avatar')?.classList.remove(CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS);
    target.setAttribute('src', src);
    applyCharacterListImageHints(target);
}

function restorePendingCharacterListAvatars() {
    const datasetSelector = `img[data-${toKebabCase(CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY)}]`;
    document.querySelectorAll(datasetSelector).forEach(img => loadCharacterListAvatar(img));
    document.querySelectorAll(`.${CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS}`).forEach(img => {
        img.classList.remove(CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS);
    });
    document.querySelectorAll(`.${CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS}`).forEach(element => {
        element.classList.remove(CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS);
    });
}

function applyNativeCharacterListImageHints() {
    document.querySelectorAll(AVATAR_LAZY_LOAD_SELECTOR).forEach(img => {
        if (img instanceof HTMLImageElement) {
            applyCharacterListImageHints(img);
        }
    });
}

function applyCharacterListImageHints(img) {
    img.loading = 'lazy';
    img.decoding = 'async';
    img.setAttribute('fetchpriority', 'low');
}

function isCharacterListAvatarThumbnailUrl(src) {
    if (!src || src === CHARACTER_LIST_LAZY_AVATAR_PLACEHOLDER_SRC) {
        return false;
    }

    try {
        const url = new URL(src, location.origin);
        const type = url.searchParams.get('type');
        return url.origin === location.origin
            && url.pathname === '/thumbnail'
            && (type === 'avatar' || type === 'persona')
            && url.searchParams.has('file');
    } catch {
        return false;
    }
}

function installCharacterListAvatarLazyLoadStyle() {
    let style = document.getElementById(CHARACTER_LIST_AVATAR_LAZY_LOAD_STYLE_ID);

    if (!style) {
        style = document.createElement('style');
        style.id = CHARACTER_LIST_AVATAR_LAZY_LOAD_STYLE_ID;
        document.head.append(style);
    }

    style.textContent = `
${CHARACTER_LIST_SELECTOR} .character_select {
    content-visibility: auto;
    contain-intrinsic-size: 72px;
}

${PERSONA_LIST_SELECTOR} .avatar-container,
${WELCOME_RECENT_CHAT_SELECTOR} {
    content-visibility: auto;
    contain-intrinsic-size: 72px;
}

body.charListGrid ${CHARACTER_LIST_SELECTOR} .character_select {
    contain-intrinsic-size: 160px 120px;
}

${CHARACTER_LIST_SELECTOR} .${CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS},
${PERSONA_LIST_SELECTOR} .${CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS},
${WELCOME_RECENT_CHAT_SELECTOR} .${CHARACTER_LIST_LAZY_AVATAR_SHELL_CLASS} {
    background: var(--SmartThemeBlurTintColor);
}

${CHARACTER_LIST_SELECTOR} img.${CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS},
${PERSONA_LIST_SELECTOR} img.${CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS},
${WELCOME_RECENT_CHAT_SELECTOR} img.${CHARACTER_LIST_LAZY_AVATAR_PENDING_CLASS} {
    opacity: 0.01;
}

${CHARACTER_LIST_SELECTOR} img.${CHARACTER_LIST_LAZY_AVATAR_LOADED_CLASS},
${PERSONA_LIST_SELECTOR} img.${CHARACTER_LIST_LAZY_AVATAR_LOADED_CLASS},
${WELCOME_RECENT_CHAT_SELECTOR} img.${CHARACTER_LIST_LAZY_AVATAR_LOADED_CLASS} {
    opacity: 1;
    transition: opacity 120ms ease;
}
`;
}

function removeCharacterListAvatarLazyLoadStyle() {
    document.getElementById(CHARACTER_LIST_AVATAR_LAZY_LOAD_STYLE_ID)?.remove();
}

const CHARACTER_LIST_OPEN_FALLBACK_ITEM_HEIGHT_LIST_PX = 72;
const CHARACTER_LIST_OPEN_FALLBACK_ITEM_HEIGHT_GRID_PX = 120;
const CHARACTER_LIST_OPEN_FALLBACK_GRID_ITEM_WIDTH_PX = 100;
const CHARACTER_LIST_OPEN_VIEWPORT_BUFFER_RATIO = 0.5;
const CHARACTER_LIST_OPEN_MIN_BUFFER_ROWS = 4;
const CHARACTER_LIST_OPEN_SCROLL_BUFFER_RATIO = 0.85;
const CHARACTER_LIST_OPEN_SCROLL_MIN_BUFFER_ROWS = 6;
const CHARACTER_LIST_OPEN_INTERSECTION_ROOT_MARGIN = '650px 0px';

function getCharacterListOpenOptimizationState() {
    if (!extensionState[CHARACTER_LIST_OPEN_OPTIMIZATION_KEY] || typeof extensionState[CHARACTER_LIST_OPEN_OPTIMIZATION_KEY] !== 'object') {
        extensionState[CHARACTER_LIST_OPEN_OPTIMIZATION_KEY] = {};
    }

    return extensionState[CHARACTER_LIST_OPEN_OPTIMIZATION_KEY];
}

function applyCharacterListOpenOptimization() {
    if (settings.topNavDrawerOptimizationEnabled) {
        installCharacterListOpenOptimization();
    } else {
        restoreCharacterListOpenOptimization();
    }
}

function installCharacterListOpenOptimization() {
    const state = getCharacterListOpenOptimizationState();
    state.enabled = true;

    installCharacterListOpenOptimizationStyle();
    installCharacterListOpenTriggerPatch(state);
    installCharacterListOpenHotswapPatch(state);
    installCharacterListOpenDrawerObserver(state);
    installCharacterListOpenPageLoadedHandler(state);
    installCharacterListOpenScrollListener(state);
    installCharacterListOpenResizeListener(state);
    installCharacterListOpenBodyGridObserver(state);

    const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
    if (drawer) {
        state.wasDrawerOpen = isCharacterListDrawerOpen(drawer);
        if (state.wasDrawerOpen) {
            captureCharacterListLayoutMetrics(state);
            syncCharacterListVisibleWindow(state, { expandOnly: true });
            installCharacterListOpenViewportObserver(state);
        } else {
            prepareCharacterListForClosedDrawer(state);
        }
    }
}

function restoreCharacterListOpenOptimization() {
    const state = getCharacterListOpenOptimizationState();
    state.enabled = false;

    clearCharacterListOpenTimers(state);
    clearCharacterListOpenDeferredScroll(state);

    if (state.drawerRetryTimer) {
        clearTimeout(state.drawerRetryTimer);
        state.drawerRetryTimer = null;
    }

    state.drawerObserver?.disconnect();
    state.drawerObserver = null;
    state.observedDrawer = null;

    state.bodyGridObserver?.disconnect();
    state.bodyGridObserver = null;

    disconnectCharacterListOpenViewportObserver(state);

    if (state.characterPageLoadedHandler) {
        eventSource.removeListener?.(event_types.CHARACTER_PAGE_LOADED, state.characterPageLoadedHandler);
        state.characterPageLoadedHandler = null;
    }

    if (state.listScrollEl && state.listScrollHandler) {
        state.listScrollEl.removeEventListener('scroll', state.listScrollHandler);
    }
    state.listScrollEl = null;
    state.listScrollHandler = null;

    if (state.windowResizeHandler) {
        window.removeEventListener('resize', state.windowResizeHandler);
        state.windowResizeHandler = null;
    }

    restoreCharacterListOpenTriggerPatch(state);
    restoreCharacterListOpenHotswapPatch(state);
    releaseAllCharacterListDeferredItems(state);
    removeCharacterListOpenOptimizationStyle();

    state.wasDrawerOpen = false;
}

function installCharacterListOpenOptimizationStyle() {
    let style = document.getElementById(CHARACTER_LIST_OPEN_OPTIMIZATION_STYLE_ID);

    if (!style) {
        style = document.createElement('style');
        style.id = CHARACTER_LIST_OPEN_OPTIMIZATION_STYLE_ID;
        document.head.append(style);
    }

    // 注意：
    // 1. 使用 data-* 属性而非 class 标记屏外卡片，彻底避免触发 ST keyboard.js 的
    //    document.body class MutationObserver（防止单次打开/关闭引爆全文档键盘交互扫描）。
    // 2. 保持固定像素尺寸的 contain-intrinsic-size，避免与已有样式的 auto 记忆尺寸互相抖动。
    // 3. 在 #rm_print_characters_block 上使用 layout style 隔离，减少卡片局部更新向上波及整页。
    //    （顶部抽屉的条件式防假死关闭过渡已统一收口至 topNavDrawers.js，覆盖全部顶栏抽屉。）
    style.textContent = `
${CHARACTER_LIST_SELECTOR} {
    contain: layout style;
}

${CHARACTER_LIST_SELECTOR} .character_select,
${CHARACTER_LIST_SELECTOR} .group_select,
${CHARACTER_LIST_SELECTOR} .bogus_folder_select {
    content-visibility: auto;
    contain-intrinsic-size: 72px;
}

body.charListGrid ${CHARACTER_LIST_SELECTOR} .character_select,
body.charListGrid ${CHARACTER_LIST_SELECTOR} .group_select,
body.charListGrid ${CHARACTER_LIST_SELECTOR} .bogus_folder_select {
    contain-intrinsic-size: 100px 120px;
}

${CHARACTER_LIST_SELECTOR} [${CHARACTER_LIST_OPEN_DEFERRED_ATTR}="1"] {
    content-visibility: hidden !important;
}
`;
}

function removeCharacterListOpenOptimizationStyle() {
    document.getElementById(CHARACTER_LIST_OPEN_OPTIMIZATION_STYLE_ID)?.remove();
}

function isCharacterListDrawerOpen(drawer) {
    return drawer instanceof Element && drawer.classList.contains('openDrawer');
}

function isCharacterListGridMode() {
    return document.body?.classList.contains('charListGrid') ?? false;
}

function isCharacterListItemDeferred(el) {
    return el instanceof Element && el.getAttribute(CHARACTER_LIST_OPEN_DEFERRED_ATTR) === '1';
}

function setCharacterListItemDeferred(el, deferred) {
    if (!(el instanceof Element)) {
        return;
    }
    if (deferred) {
        if (el.getAttribute(CHARACTER_LIST_OPEN_DEFERRED_ATTR) !== '1') {
            el.setAttribute(CHARACTER_LIST_OPEN_DEFERRED_ATTR, '1');
        }
    } else if (el.hasAttribute(CHARACTER_LIST_OPEN_DEFERRED_ATTR)) {
        el.removeAttribute(CHARACTER_LIST_OPEN_DEFERRED_ATTR);
    }
}

function getCharacterListItems(listEl) {
    if (!(listEl instanceof Element)) {
        return [];
    }

    return Array.from(listEl.children).filter(el => el instanceof Element && el.matches(CHARACTER_LIST_ITEM_SELECTOR));
}

function computeCharacterListVisibleRange({
    itemCount,
    viewportHeight,
    scrollTop = 0,
    itemHeight = CHARACTER_LIST_OPEN_FALLBACK_ITEM_HEIGHT_LIST_PX,
    columns = 1,
    headerOffset = 0,
    bufferRatio = CHARACTER_LIST_OPEN_VIEWPORT_BUFFER_RATIO,
    minBufferRows = CHARACTER_LIST_OPEN_MIN_BUFFER_ROWS,
}) {
    if (!Number.isFinite(itemCount) || itemCount <= 0) {
        return { startIndex: 0, endIndex: -1 };
    }

    const safeColumns = Math.max(1, Math.floor(Number(columns) || 1));
    const safeItemHeight = Math.max(24, Number(itemHeight) || CHARACTER_LIST_OPEN_FALLBACK_ITEM_HEIGHT_LIST_PX);
    const safeViewportHeight = Math.max(200, Number(viewportHeight) || 900);
    const safeHeaderOffset = Math.max(0, Math.min(safeViewportHeight * 0.6, Number(headerOffset) || 0));
    const visibleListHeight = Math.max(safeItemHeight, safeViewportHeight - safeHeaderOffset);
    const safeScrollTop = Math.max(0, Number(scrollTop) || 0);

    const bufferPx = Math.max(visibleListHeight * bufferRatio, safeItemHeight * minBufferRows);
    const firstVisibleRow = Math.max(0, Math.floor((safeScrollTop - bufferPx) / safeItemHeight));
    const lastVisibleRow = Math.ceil((safeScrollTop + visibleListHeight + bufferPx) / safeItemHeight);

    const startIndex = Math.max(0, firstVisibleRow * safeColumns);
    const endIndex = Math.min(itemCount - 1, ((lastVisibleRow + 1) * safeColumns) - 1);

    return { startIndex, endIndex };
}

function estimateCharacterListMetrics(state, listEl, drawerEl) {
    const gridMode = isCharacterListGridMode();
    const viewportHeight = Math.max(200, window.innerHeight || document.documentElement?.clientHeight || 900);
    const cached = gridMode ? state.gridMetrics : state.listMetrics;

    let itemHeight = cached?.itemHeight
        || (gridMode ? CHARACTER_LIST_OPEN_FALLBACK_ITEM_HEIGHT_GRID_PX : CHARACTER_LIST_OPEN_FALLBACK_ITEM_HEIGHT_LIST_PX);
    let columns = gridMode ? (cached?.columns || 3) : 1;
    let headerOffset = cached?.headerOffset ?? 160;

    if (gridMode && !cached?.columns) {
        const estimatedWidth = drawerEl?.clientWidth
            || listEl?.clientWidth
            || Math.min(window.innerWidth || 400, 420);
        if (estimatedWidth > 0) {
            columns = Math.max(2, Math.floor((estimatedWidth + 5) / (CHARACTER_LIST_OPEN_FALLBACK_GRID_ITEM_WIDTH_PX + 5)));
        }
    }

    const scrollTop = Number.isFinite(state.lastScrollTop)
        ? state.lastScrollTop
        : (listEl?.scrollTop || 0);

    return {
        gridMode,
        viewportHeight,
        itemHeight,
        columns,
        headerOffset,
        scrollTop,
    };
}

function captureCharacterListLayoutMetrics(state) {
    const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
    const listEl = document.querySelector(CHARACTER_LIST_SELECTOR);
    if (!drawer || !listEl || !isCharacterListDrawerOpen(drawer)) {
        return;
    }

    const listRect = listEl.getBoundingClientRect();
    if (listRect.width <= 0 || listRect.height <= 0) {
        return;
    }

    const items = getCharacterListItems(listEl);
    if (!items.length) {
        return;
    }

    const gridMode = isCharacterListGridMode();
    const measuredHeights = [];
    const firstRowTops = [];
    const maxSample = Math.min(items.length, 24);

    for (let i = 0; i < maxSample; i++) {
        const item = items[i];
        if (isCharacterListItemDeferred(item)) {
            continue;
        }
        const rect = item.getBoundingClientRect();
        if (rect.height > 10 && rect.width > 10) {
            measuredHeights.push(rect.height);
            firstRowTops.push(rect.top);
        }
    }

    if (!measuredHeights.length) {
        return;
    }

    measuredHeights.sort((a, b) => a - b);
    const medianHeight = measuredHeights[Math.floor(measuredHeights.length / 2)];

    let columns = 1;
    if (gridMode) {
        const baseTop = firstRowTops[0];
        let sameRowCount = 0;
        for (const top of firstRowTops) {
            if (Math.abs(top - baseTop) <= Math.max(12, medianHeight * 0.45)) {
                sameRowCount++;
            } else {
                break;
            }
        }
        if (sameRowCount >= 2) {
            columns = sameRowCount;
        } else {
            columns = Math.max(2, Math.floor((listRect.width + 5) / (CHARACTER_LIST_OPEN_FALLBACK_GRID_ITEM_WIDTH_PX + 5)));
        }
    }

    const metrics = {
        itemHeight: Math.max(28, Math.round(medianHeight + (gridMode ? 5 : 2))),
        columns,
        headerOffset: Math.max(0, Math.round(listRect.top)),
    };

    if (gridMode) {
        state.gridMetrics = metrics;
    } else {
        state.listMetrics = metrics;
    }
    state.lastScrollTop = listEl.scrollTop || 0;
}

function syncCharacterListVisibleWindow(state, { expandOnly = false, bufferRatio, minBufferRows } = {}) {
    const listEl = document.querySelector(CHARACTER_LIST_SELECTOR);
    const drawerEl = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
    if (!listEl) {
        return;
    }

    const items = getCharacterListItems(listEl);
    if (!items.length) {
        state.hasDeferredItems = false;
        return;
    }

    const metrics = estimateCharacterListMetrics(state, listEl, drawerEl);
    const { startIndex, endIndex } = computeCharacterListVisibleRange({
        itemCount: items.length,
        viewportHeight: metrics.viewportHeight,
        scrollTop: metrics.scrollTop,
        itemHeight: metrics.itemHeight,
        columns: metrics.columns,
        headerOffset: metrics.headerOffset,
        bufferRatio: bufferRatio ?? (expandOnly ? CHARACTER_LIST_OPEN_SCROLL_BUFFER_RATIO : CHARACTER_LIST_OPEN_VIEWPORT_BUFFER_RATIO),
        minBufferRows: minBufferRows ?? (expandOnly ? CHARACTER_LIST_OPEN_SCROLL_MIN_BUFFER_ROWS : CHARACTER_LIST_OPEN_MIN_BUFFER_ROWS),
    });

    if (startIndex === 0 && endIndex >= items.length - 1) {
        releaseAllCharacterListDeferredItems(state, listEl);
        return;
    }

    let remainingDeferred = 0;
    for (let i = 0; i < items.length; i++) {
        const shouldKeepVisible = i >= startIndex && i <= endIndex;
        if (shouldKeepVisible) {
            setCharacterListItemDeferred(items[i], false);
        } else if (!expandOnly) {
            setCharacterListItemDeferred(items[i], true);
            remainingDeferred++;
        } else if (isCharacterListItemDeferred(items[i])) {
            remainingDeferred++;
        }
    }

    state.hasDeferredItems = remainingDeferred > 0;
}

function prepareCharacterListForClosedDrawer(state) {
    if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
        return;
    }

    const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
    if (!drawer || isCharacterListDrawerOpen(drawer)) {
        return;
    }

    clearCharacterListOpenTimers(state);
    disconnectCharacterListOpenViewportObserver(state);
    syncCharacterListVisibleWindow(state, { expandOnly: false });
}

function releaseAllCharacterListDeferredItems(state, listEl = document.querySelector(CHARACTER_LIST_SELECTOR)) {
    clearCharacterListOpenTimers(state);
    state.hasDeferredItems = false;

    if (!listEl) {
        return;
    }

    listEl.querySelectorAll(`[${CHARACTER_LIST_OPEN_DEFERRED_ATTR}]`).forEach(el => {
        el.removeAttribute(CHARACTER_LIST_OPEN_DEFERRED_ATTR);
    });
}

function clearCharacterListOpenTimers(state) {
    if (state.metricsRafId) {
        cancelAnimationFrame(state.metricsRafId);
        state.metricsRafId = null;
    }
    if (state.scrollSyncRafId) {
        cancelAnimationFrame(state.scrollSyncRafId);
        state.scrollSyncRafId = null;
    }
    if (state.postOpenRafId) {
        cancelAnimationFrame(state.postOpenRafId);
        state.postOpenRafId = null;
    }
}

function disconnectCharacterListOpenViewportObserver(state) {
    state.viewportObserver?.disconnect();
    state.viewportObserver = null;
    state.viewportObservedList = null;
}

function installCharacterListOpenViewportObserver(state) {
    disconnectCharacterListOpenViewportObserver(state);

    if (!settings.topNavDrawerOptimizationEnabled || !state.enabled || !state.hasDeferredItems) {
        return;
    }

    if (typeof IntersectionObserver !== 'function') {
        releaseAllCharacterListDeferredItems(state);
        return;
    }

    const listEl = document.querySelector(CHARACTER_LIST_SELECTOR);
    const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
    if (!listEl || !drawer || !isCharacterListDrawerOpen(drawer)) {
        return;
    }

    const deferredItems = Array.from(listEl.querySelectorAll(`[${CHARACTER_LIST_OPEN_DEFERRED_ATTR}="1"]`));
    if (!deferredItems.length) {
        state.hasDeferredItems = false;
        return;
    }

    const observer = new IntersectionObserver((entries) => {
        if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
            return;
        }

        let unlockedAny = false;
        for (const entry of entries) {
            if (entry.isIntersecting || entry.intersectionRatio > 0) {
                const target = entry.target;
                if (isCharacterListItemDeferred(target)) {
                    setCharacterListItemDeferred(target, false);
                    unlockedAny = true;
                }
                observer.unobserve(target);
            }
        }

        if (unlockedAny) {
            state.hasDeferredItems = Boolean(listEl.querySelector(`[${CHARACTER_LIST_OPEN_DEFERRED_ATTR}="1"]`));
            if (!state.hasDeferredItems) {
                disconnectCharacterListOpenViewportObserver(state);
            }
        }
    }, {
        root: listEl,
        rootMargin: CHARACTER_LIST_OPEN_INTERSECTION_ROOT_MARGIN,
        threshold: 0,
    });

    for (const item of deferredItems) {
        observer.observe(item);
    }

    state.viewportObserver = observer;
    state.viewportObservedList = listEl;
}

function handleCharacterListDrawerOpened(state) {
    clearCharacterListOpenTimers(state);

    // 首帧保持屏外卡片的 content-visibility: hidden（不要在首帧前一次性全部放开，否则 Chromium 会
    // 在首帧同步对全部 100 张卡做全量 Layout + 触发 15 个额外远程字体切片下载）；
    // 等首帧真正渲染完毕后，在下一帧挂上以 #rm_print_characters_block 为 root 的 IntersectionObserver
    // 并回采真实卡高/列数，随用户滚动按需解锁靠近视口的卡片。
    state.postOpenRafId = requestAnimationFrame(() => {
        state.postOpenRafId = requestAnimationFrame(() => {
            state.postOpenRafId = null;
            if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
                return;
            }
            const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
            if (!drawer || !isCharacterListDrawerOpen(drawer)) {
                return;
            }

            captureCharacterListLayoutMetrics(state);
            if (state.hasDeferredItems) {
                syncCharacterListVisibleWindow(state, { expandOnly: true });
                installCharacterListOpenViewportObserver(state);
            }
        });
    });
}

function installCharacterListOpenDrawerObserver(state) {
    const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
    if (!drawer) {
        if (!state.drawerRetryTimer) {
            state.drawerRetryTimer = setTimeout(() => {
                state.drawerRetryTimer = null;
                if (settings.topNavDrawerOptimizationEnabled && state.enabled) {
                    installCharacterListOpenDrawerObserver(state);
                    installCharacterListOpenScrollListener(state);
                    prepareCharacterListForClosedDrawer(state);
                }
            }, 1000);
        }
        return;
    }

    if (state.drawerObserver && state.observedDrawer === drawer) {
        return;
    }

    state.drawerObserver?.disconnect();
    state.observedDrawer = drawer;
    state.wasDrawerOpen = isCharacterListDrawerOpen(drawer);

    state.drawerObserver = new MutationObserver(() => {
        if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
            return;
        }

        const isOpen = isCharacterListDrawerOpen(drawer);
        if (isOpen === state.wasDrawerOpen) {
            return;
        }
        state.wasDrawerOpen = isOpen;

        if (isOpen) {
            handleCharacterListDrawerOpened(state);
        } else {
            prepareCharacterListForClosedDrawer(state);
        }
    });

    state.drawerObserver.observe(drawer, {
        attributes: true,
        attributeFilter: ['class'],
    });
}

function installCharacterListOpenBodyGridObserver(state) {
    if (state.bodyGridObserver || !document.body) {
        return;
    }

    state.lastGridMode = isCharacterListGridMode();
    state.bodyGridObserver = new MutationObserver(() => {
        if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
            return;
        }

        const gridMode = isCharacterListGridMode();
        if (gridMode === state.lastGridMode) {
            return;
        }
        state.lastGridMode = gridMode;

        const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
        if (drawer && isCharacterListDrawerOpen(drawer)) {
            syncCharacterListVisibleWindow(state, { expandOnly: true });
            state.metricsRafId = requestAnimationFrame(() => {
                state.metricsRafId = null;
                captureCharacterListLayoutMetrics(state);
                syncCharacterListVisibleWindow(state, { expandOnly: true });
                installCharacterListOpenViewportObserver(state);
            });
        } else {
            prepareCharacterListForClosedDrawer(state);
        }
    });

    state.bodyGridObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['class'],
    });
}

function installCharacterListOpenPageLoadedHandler(state) {
    if (state.characterPageLoadedHandler) {
        return;
    }

    state.characterPageLoadedHandler = () => {
        if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
            return;
        }

        const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
        if (drawer && !isCharacterListDrawerOpen(drawer)) {
            prepareCharacterListForClosedDrawer(state);
            return;
        }

        // 抽屉已打开时切页/筛选/排序：按当前视口窗口设置初始可见卡，避免瞬间把 100 张新卡一次全排版
        syncCharacterListVisibleWindow(state, { expandOnly: false });
        state.metricsRafId = requestAnimationFrame(() => {
            state.metricsRafId = null;
            captureCharacterListLayoutMetrics(state);
            syncCharacterListVisibleWindow(state, { expandOnly: true });
            installCharacterListOpenViewportObserver(state);
        });
    };

    eventSource.on(event_types.CHARACTER_PAGE_LOADED, state.characterPageLoadedHandler);
}

function installCharacterListOpenScrollListener(state) {
    const listEl = document.querySelector(CHARACTER_LIST_SELECTOR);
    if (!listEl) {
        return;
    }

    if (state.listScrollEl === listEl && state.listScrollHandler) {
        return;
    }

    if (state.listScrollEl && state.listScrollHandler) {
        state.listScrollEl.removeEventListener('scroll', state.listScrollHandler);
    }

    state.listScrollEl = listEl;
    state.listScrollHandler = (event) => {
        // 忽略合成/程序派发的 scroll（尤其是 ST 打开抽屉时 trigger('scroll') 产生的事件），
        // 防止抽屉刚打开还没绘制首帧就把屏外卡片全部提前解锁！
        if (event && event.isTrusted === false) {
            return;
        }

        state.lastScrollTop = listEl.scrollTop || 0;
        if (!state.hasDeferredItems || state.scrollSyncRafId) {
            return;
        }

        state.scrollSyncRafId = requestAnimationFrame(() => {
            state.scrollSyncRafId = null;
            if (!settings.topNavDrawerOptimizationEnabled || !state.enabled || !state.hasDeferredItems) {
                return;
            }
            syncCharacterListVisibleWindow(state, { expandOnly: true });
        });
    };

    listEl.addEventListener('scroll', state.listScrollHandler, { passive: true });
}

function installCharacterListOpenResizeListener(state) {
    if (state.windowResizeHandler) {
        return;
    }

    state.windowResizeHandler = () => {
        if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
            return;
        }

        const drawer = document.querySelector(CHARACTER_LIST_DRAWER_SELECTOR);
        if (drawer && isCharacterListDrawerOpen(drawer)) {
            state.gridMetrics = null;
            captureCharacterListLayoutMetrics(state);
            if (state.hasDeferredItems) {
                syncCharacterListVisibleWindow(state, { expandOnly: true });
                installCharacterListOpenViewportObserver(state);
            }
        } else {
            // 窗口尺寸变化后清空缓存的列数，下次按新视口重新估算
            state.gridMetrics = null;
            prepareCharacterListForClosedDrawer(state);
        }
    };

    window.addEventListener('resize', state.windowResizeHandler, { passive: true });
}

function clearCharacterListOpenDeferredScroll(state) {
    if (state.deferredScrollRafId) {
        cancelAnimationFrame(state.deferredScrollRafId);
        state.deferredScrollRafId = null;
    }
}

function isCharacterListOnlyJqueryCollection(collection) {
    if (!collection || typeof collection.length !== 'number' || collection.length === 0) {
        return false;
    }

    let matched = false;
    for (let i = 0; i < collection.length; i++) {
        const el = collection[i];
        if (!(el instanceof Element) || el.id !== 'rm_print_characters_block') {
            return false;
        }
        matched = true;
    }

    return matched;
}

function installCharacterListOpenTriggerPatch(state) {
    const jq = globalThis.jQuery;
    const originalTrigger = jq?.fn?.trigger;

    if (typeof originalTrigger !== 'function') {
        return;
    }

    if (state.patchedTrigger) {
        return;
    }

    function patchedTrigger(event, data, ...rest) {
        const eventType = typeof event === 'string' ? event : event?.type;

        // ST 的 doNavbarIconClick 在打开 #right-nav-panel 时会立即调用
        // $('#rm_print_characters_block').trigger('scroll')。jQuery.trigger('scroll') 会调用原生
        // elem.scroll()，直接触发 20-33ms 的强制同步重排（UpdateLayoutTree + Layout）。
        // 延迟两帧（首帧绘制完成后）再触发 jQuery scroll 处理器与非冒泡原生 scroll 事件，
        // 既不影响第三方扩展的 scroll 监听，也不干扰首帧渲染。
        if (
            settings.topNavDrawerOptimizationEnabled
            && state.enabled
            && eventType === 'scroll'
            && isCharacterListOnlyJqueryCollection(this)
        ) {
            const target = this[0];
            clearCharacterListOpenDeferredScroll(state);
            state.deferredScrollRafId = requestAnimationFrame(() => {
                state.deferredScrollRafId = requestAnimationFrame(() => {
                    state.deferredScrollRafId = null;
                    if (!target || !document.contains(target)) {
                        return;
                    }
                    if (typeof jq.fn.triggerHandler === 'function') {
                        jq(target).triggerHandler('scroll', data);
                    }
                    target.dispatchEvent(new Event('scroll', { bubbles: false }));
                });
            });
            return this;
        }

        return originalTrigger.call(this, event, data, ...rest);
    }

    patchedTrigger.__baiBaiToolkitCharacterListOpenTriggerPatched = true;
    patchedTrigger.__baiBaiToolkitOriginalTrigger = originalTrigger;
    Object.assign(patchedTrigger, originalTrigger);

    state.originalTrigger = originalTrigger;
    state.patchedTrigger = patchedTrigger;
    jq.fn.trigger = patchedTrigger;
}

function restoreCharacterListOpenTriggerPatch(state) {
    if (!state.patchedTrigger || !globalThis.jQuery?.fn) {
        return;
    }

    if (globalThis.jQuery.fn.trigger === state.patchedTrigger && typeof state.originalTrigger === 'function') {
        globalThis.jQuery.fn.trigger = state.originalTrigger;
        state.originalTrigger = null;
        state.patchedTrigger = null;
    }
    // 若已被后续其他模块包装了 jQuery.fn.trigger，则保留 state.patchedTrigger 防止重复包裹，
    // 且因 state.enabled = false 此时已自动退化为无副作用透传。
}

function isHotswapJqueryCollection(collection) {
    if (!collection || collection.length !== 1) {
        return false;
    }

    const el = collection[0];
    return el instanceof Element && el.matches(CHARACTER_LIST_HOTSWAP_SELECTOR);
}

function extractHotswapItemSignature(el) {
    if (!(el instanceof Element)) {
        return '';
    }

    const type = el.getAttribute('data-type') ?? '';
    const chid = el.getAttribute('data-chid') ?? el.getAttribute('chid') ?? '';
    const grid = el.getAttribute('data-grid') ?? el.getAttribute('grid') ?? '';
    const pid = el.getAttribute('data-pid') ?? '';
    const title = el.getAttribute('title') ?? '';
    const imgs = el.querySelectorAll('img');
    const imgSrc = Array.from(imgs)
        .map(img => img.dataset?.[CHARACTER_LIST_LAZY_AVATAR_SRC_DATASET_KEY] || img.getAttribute('src') || '')
        .join(',');
    const favClass = el.classList.contains('is_fav') ? '1' : '0';

    return `${type}|${chid}|${grid}|${pid}|${title}|${imgSrc}|${favClass}`;
}

function computeHotswapContainerSignature(container) {
    if (!(container instanceof Element)) {
        return '';
    }

    const parts = [];
    for (const child of container.children) {
        parts.push(extractHotswapItemSignature(child));
    }
    return parts.join('\n');
}

function collectHotswapAppendElements(args) {
    const elements = [];

    const visit = (arg) => {
        if (!arg) {
            return;
        }
        if (arg instanceof DocumentFragment) {
            for (const child of arg.children) {
                elements.push(child);
            }
            return;
        }
        if (arg instanceof Element) {
            elements.push(arg);
            return;
        }
        if (arg.jquery && typeof arg.each === 'function') {
            arg.each((_, item) => {
                if (item instanceof Element) {
                    elements.push(item);
                }
            });
            return;
        }
        if (Array.isArray(arg)) {
            for (const item of arg) {
                visit(item);
            }
        }
    };

    for (const arg of args) {
        visit(arg);
    }

    return elements;
}

function installCharacterListOpenHotswapPatch(state) {
    const jq = globalThis.jQuery;
    if (!jq?.fn) {
        return;
    }

    if (typeof jq.fn.html === 'function' && !state.patchedHotswapHtml) {
        const originalHtml = jq.fn.html;

        function patchedHotswapHtml(...args) {
            if (
                args.length > 0
                && settings.topNavDrawerOptimizationEnabled
                && state.enabled
                && isHotswapJqueryCollection(this)
            ) {
                const container = this[0];
                if (state.pendingHotswapDefer && !state.pendingHotswapDefer.flushed && state.pendingHotswapDefer.container === container) {
                    state.pendingHotswapDefer.flushed = true;
                    state.pendingHotswapDefer = null;
                }
                const nextHtml = typeof args[0] === 'string' ? args[0] : null;
                if (nextHtml !== null && state.lastHotswapRawHtml === nextHtml && container.children.length > 0 && !container.querySelector('.avatar')) {
                    // 无收藏提示文案完全未变，跳过重设 innerHTML
                    return this;
                }
                state.lastHotswapRawHtml = nextHtml;
            }

            return originalHtml.apply(this, args);
        }

        patchedHotswapHtml.__baiBaiToolkitHotswapPatched = true;
        patchedHotswapHtml.__baiBaiToolkitOriginalHtml = originalHtml;
        Object.assign(patchedHotswapHtml, originalHtml);

        state.originalHotswapHtml = originalHtml;
        state.patchedHotswapHtml = patchedHotswapHtml;
        jq.fn.html = patchedHotswapHtml;
    }

    if (typeof jq.fn.empty === 'function' && !state.patchedHotswapEmpty) {
        const originalEmpty = jq.fn.empty;

        function patchedHotswapEmpty(...args) {
            if (
                settings.topNavDrawerOptimizationEnabled
                && state.enabled
                && isHotswapJqueryCollection(this)
            ) {
                state.lastHotswapRawHtml = null;
                const container = this[0];
                const existingSignature = computeHotswapContainerSignature(container);
                if (existingSignature) {
                    // 暂不立刻清空 DOM，而是记住现有快照；紧接着的 append 若内容完全一致，直接跳过整次销毁与重建。
                    state.pendingHotswapDefer = {
                        container,
                        existingSignature,
                        appendedElements: [],
                        flushed: false,
                        scheduled: false,
                    };
                    scheduleFinalizePendingHotswap(state, state.pendingHotswapDefer);
                    return this;
                }
            }

            return originalEmpty.apply(this, args);
        }

        patchedHotswapEmpty.__baiBaiToolkitHotswapPatched = true;
        patchedHotswapEmpty.__baiBaiToolkitOriginalEmpty = originalEmpty;
        Object.assign(patchedHotswapEmpty, originalEmpty);

        state.originalHotswapEmpty = originalEmpty;
        state.patchedHotswapEmpty = patchedHotswapEmpty;
        jq.fn.empty = patchedHotswapEmpty;
    }

    if (typeof jq.fn.append === 'function' && !state.patchedHotswapAppend) {
        const originalAppend = jq.fn.append;

        function patchedHotswapAppend(...args) {
            const pending = state.pendingHotswapDefer;
            if (
                pending
                && !pending.flushed
                && settings.topNavDrawerOptimizationEnabled
                && state.enabled
                && isHotswapJqueryCollection(this)
                && this[0] === pending.container
            ) {
                const incoming = collectHotswapAppendElements(args);
                if (incoming.length > 0) {
                    pending.appendedElements.push(...incoming);
                    return this;
                }
                // 收到非元素参数（例如字符串 HTML），直接退回原生执行，保证兼容性。
                flushPendingHotswapNow(state, pending);
            }

            return originalAppend.apply(this, args);
        }

        patchedHotswapAppend.__baiBaiToolkitHotswapPatched = true;
        patchedHotswapAppend.__baiBaiToolkitOriginalAppend = originalAppend;
        Object.assign(patchedHotswapAppend, originalAppend);

        state.originalHotswapAppend = originalAppend;
        state.patchedHotswapAppend = patchedHotswapAppend;
        jq.fn.append = patchedHotswapAppend;
    }
}

function scheduleFinalizePendingHotswap(state, pending) {
    if (pending.scheduled) {
        return;
    }
    pending.scheduled = true;

    Promise.resolve().then(() => {
        if (pending.flushed || state.pendingHotswapDefer !== pending) {
            return;
        }
        finalizePendingHotswap(state, pending);
    });
}

function flushPendingHotswapNow(state, pending) {
    if (pending.flushed) {
        return;
    }
    pending.flushed = true;
    if (state.pendingHotswapDefer === pending) {
        state.pendingHotswapDefer = null;
    }

    const jq = globalThis.jQuery;
    if (!jq || !pending.container) {
        return;
    }

    const $container = jq(pending.container);
    if (typeof state.originalHotswapEmpty === 'function') {
        state.originalHotswapEmpty.call($container);
    } else {
        pending.container.replaceChildren();
    }

    if (pending.appendedElements.length > 0) {
        if (typeof state.originalHotswapAppend === 'function') {
            state.originalHotswapAppend.call($container, pending.appendedElements);
        } else {
            pending.container.append(...pending.appendedElements);
        }
    }
}

function finalizePendingHotswap(state, pending) {
    if (pending.flushed) {
        return;
    }

    const nextSignature = pending.appendedElements.map(extractHotswapItemSignature).join('\n');
    if (nextSignature === pending.existingSignature) {
        // 收藏列表完全一致，跳过无意义的 DOM 清空 + 重建 + 头像重新解码。
        pending.flushed = true;
        if (state.pendingHotswapDefer === pending) {
            state.pendingHotswapDefer = null;
        }
        return;
    }

    flushPendingHotswapNow(state, pending);
}

function restoreCharacterListOpenHotswapPatch(state) {
    if (state.pendingHotswapDefer && !state.pendingHotswapDefer.flushed) {
        flushPendingHotswapNow(state, state.pendingHotswapDefer);
    }
    state.pendingHotswapDefer = null;

    const jq = globalThis.jQuery;
    if (!jq?.fn) {
        return;
    }

    if (state.patchedHotswapHtml && jq.fn.html === state.patchedHotswapHtml && typeof state.originalHotswapHtml === 'function') {
        jq.fn.html = state.originalHotswapHtml;
        state.originalHotswapHtml = null;
        state.patchedHotswapHtml = null;
    }
    if (state.patchedHotswapEmpty && jq.fn.empty === state.patchedHotswapEmpty && typeof state.originalHotswapEmpty === 'function') {
        jq.fn.empty = state.originalHotswapEmpty;
        state.originalHotswapEmpty = null;
        state.patchedHotswapEmpty = null;
    }
    if (state.patchedHotswapAppend && jq.fn.append === state.patchedHotswapAppend && typeof state.originalHotswapAppend === 'function') {
        jq.fn.append = state.originalHotswapAppend;
        state.originalHotswapAppend = null;
        state.patchedHotswapAppend = null;
    }

    state.lastHotswapRawHtml = null;
}

export {
    applyCharacterListAvatarLazyLoadOptimization,
    applyCharacterListImageHints,
    applyCharacterListOpenOptimization,
    applyCharacterSearchInputOptimization,
    applyNativeCharacterListImageHints,
    computeCharacterListVisibleRange,
    deferCharacterListAvatarImage,
    deferCharacterListAvatarNode,
    getCharacterListAvatarLazyLoadState,
    getCharacterListOpenOptimizationState,
    installCharacterListAvatarAppendPatch,
    installCharacterListAvatarIntersectionObserver,
    installCharacterListAvatarLazyLoadOptimization,
    installCharacterListAvatarLazyLoadStyle,
    installCharacterListAvatarMutationObserver,
    installCharacterListAvatarNativeAppendPatch,
    installCharacterListAvatarPageLoadedHandler,
    installCharacterListOpenOptimization,
    installCharacterSearchInputOptimization,
    isCharacterListAvatarThumbnailUrl,
    loadCharacterListAvatar,
    observeCharacterListAvatar,
    prepareCharacterListAvatarAppendArgument,
    prepareCharacterListAvatarAppendArguments,
    processCharacterListAvatars,
    removeCharacterListAvatarLazyLoadStyle,
    removeCharacterSearchInputOptimization,
    restoreCharacterListAvatarAppendPatch,
    restoreCharacterListAvatarLazyLoadOptimization,
    restoreCharacterListAvatarNativeAppendPatch,
    restoreCharacterListOpenOptimization,
    restorePendingCharacterListAvatars,
    scheduleProcessCharacterListAvatars,
    shouldPrepareCharacterListAppend,
    shouldPrepareCharacterListNativeAppend,
    triggerCharacterSearch,
};
