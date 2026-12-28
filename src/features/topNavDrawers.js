import {
    BOTTOM_POPUP_MENU_IDS,
    BOTTOM_POPUP_MENU_OPEN_ATTR,
    BOTTOM_POPUP_MENU_SELECTOR,
    CUSTOM_CSS_STYLE_ID,
    TOP_NAV_BACKGROUND_ITEM_SELECTOR,
    TOP_NAV_DRAWER_MOTION_MODE_ATTR,
    TOP_NAV_DRAWER_MOTION_MODE_GPU_ENTER,
    TOP_NAV_DRAWER_MOTION_MODE_NO_STALL,
    TOP_NAV_DRAWER_OPTIMIZATION_KEY,
    TOP_NAV_DRAWER_OPTIMIZATION_STYLE_ID,
    TOP_NAV_DRAWER_SELECTOR,
    TOP_NAV_HOLDER_SELECTOR,
    TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR,
    TOP_NAV_ICON_SELECTOR,
} from './constants.js';
import { extensionState, settings } from './state.js';

const NON_COLLAPSIBLE_HEIGHT_KEYWORDS = new Set(['auto', 'fit-content', 'max-content', 'min-content']);
const BOTTOM_POPUP_MENU_ID_SET = new Set(BOTTOM_POPUP_MENU_IDS);

function getTopNavDrawerOptimizationState() {
    if (!extensionState[TOP_NAV_DRAWER_OPTIMIZATION_KEY] || typeof extensionState[TOP_NAV_DRAWER_OPTIMIZATION_KEY] !== 'object') {
        extensionState[TOP_NAV_DRAWER_OPTIMIZATION_KEY] = {};
    }

    return extensionState[TOP_NAV_DRAWER_OPTIMIZATION_KEY];
}

function isTopNavDrawerOptimizationActive() {
    return Boolean(settings.topNavDrawerOptimizationEnabled);
}

function getManagedTopNavDrawers() {
    if (!settings.topNavDrawerOptimizationEnabled) {
        return [];
    }

    return Array.from(document.querySelectorAll(TOP_NAV_DRAWER_SELECTOR));
}

function parseMaxDurationMs(value) {
    if (typeof value !== 'string' || !value.trim()) {
        return 0;
    }

    let maxMs = 0;
    for (const part of value.split(',')) {
        const token = part.trim().toLowerCase();
        if (token.endsWith('ms')) {
            const num = parseFloat(token);
            if (Number.isFinite(num)) maxMs = Math.max(maxMs, num);
        } else if (token.endsWith('s')) {
            const num = parseFloat(token) * 1000;
            if (Number.isFinite(num)) maxMs = Math.max(maxMs, num);
        }
    }
    return maxMs;
}

function hasCustomVisualTransition(transitionProperty) {
    if (typeof transitionProperty !== 'string' || !transitionProperty.trim()) {
        return false;
    }

    const props = transitionProperty.split(',').map(p => p.trim().toLowerCase()).filter(Boolean);
    if (!props.length || props.every(p => p === 'none')) {
        return false;
    }

    // ST 原版 .drawer-content 只过渡 `height, display`；若主题定义了 transform/opacity/all 等，完整保留。
    return props.some(p => p !== 'height' && p !== 'display');
}

function hasCustomKeyframeAnimation(animationName) {
    if (typeof animationName !== 'string' || !animationName.trim()) {
        return false;
    }

    const names = animationName.split(',').map(n => n.trim().toLowerCase()).filter(Boolean);
    return names.some(n => n !== 'none' && n !== 'hide-scroll');
}

function isCssZero(value) {
    return typeof value === 'string' && /^0(?:\.0+)?[a-z%]*$/.test(value.trim().toLowerCase());
}

function approxLengthPx(value, viewportHeight) {
    if (typeof value !== 'string') {
        return null;
    }

    const s = value.trim().toLowerCase();
    if (!s || s === 'none' || s === 'unset' || s === 'initial' || NON_COLLAPSIBLE_HEIGHT_KEYWORDS.has(s)) {
        return null;
    }
    if (isCssZero(s)) {
        return 0;
    }

    const single = parseSingleLength(s, viewportHeight);
    if (single !== null) {
        return single;
    }

    if (s.startsWith('calc(')) {
        let body = s.slice(5, -1).trim();
        for (let i = 0; i < 6 && body.includes('('); i++) {
            const next = body.replace(/(?:calc)?\(([^()]*)\)/g, (_, inner) => {
                const v = evalLinearCalc(inner, viewportHeight);
                return v === null ? '0px' : `${v}px`;
            });
            if (next === body) break;
            body = next;
        }
        return evalLinearCalc(body, viewportHeight);
    }

    return null;
}

function parseSingleLength(token, viewportHeight) {
    if (isCssZero(token)) return 0;
    let m = token.match(/^([+-]?\d+(?:\.\d+)?)px$/);
    if (m) return parseFloat(m[1]);
    m = token.match(/^([+-]?\d+(?:\.\d+)?)(d?vh|svh|lvh|%)$/);
    if (m) return (parseFloat(m[1]) / 100) * viewportHeight;
    m = token.match(/^([+-]?\d+(?:\.\d+)?)r?em$/);
    if (m) return parseFloat(m[1]) * 16;
    return null;
}

function evalLinearCalc(expr, viewportHeight) {
    const tokens = expr.trim().replace(/\s+([+-])\s+/g, ' $1').split(/\s+/).filter(Boolean);
    let sum = 0;
    let hit = false;
    for (const raw of tokens) {
        const sign = raw.startsWith('-') ? -1 : 1;
        const part = raw.replace(/^[+-]/, '');
        const v = parseSingleLength(part, viewportHeight);
        if (v !== null && Number.isFinite(v)) {
            sum += sign * v;
            hit = true;
        }
    }
    return hit ? sum : null;
}

function isDrawerHeightLocked(computed, isOpen, viewportHeight) {
    const minHeightThreshold = Math.max(200, viewportHeight * 0.5);
    const minPx = approxLengthPx(computed.minHeight || '', viewportHeight);
    if (minPx !== null && minPx >= minHeightThreshold) {
        return true;
    }

    if (isOpen) {
        return false;
    }

    const rawHeight = (computed.height || '').trim().toLowerCase();
    if (!rawHeight || isCssZero(rawHeight)) {
        return false;
    }
    // 主题在关闭态覆写了 height: auto（如 SAYA / 白玫瑰）或锁高 >= 150px（如双色盒子 100dvh、iOS calc(100dvh - 70px)）
    if (NON_COLLAPSIBLE_HEIGHT_KEYWORDS.has(rawHeight)) {
        return true;
    }
    const hPx = approxLengthPx(rawHeight, viewportHeight);
    return hPx !== null ? hPx >= 150 : (rawHeight.startsWith('calc(') && /(?:vh|dvh|svh|lvh|%)/.test(rawHeight));
}

function resolveTopNavDrawerMotionMode(drawer, { replaceStockHeightTransition = true } = {}) {
    if (!(drawer instanceof Element) || typeof window.getComputedStyle !== 'function') {
        return null;
    }

    const prevMode = drawer.getAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR);
    if (prevMode !== null) {
        drawer.removeAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR);
    }

    try {
        const computed = window.getComputedStyle(drawer);
        const behavior = (computed.transitionBehavior || '').toLowerCase();
        const durationMs = parseMaxDurationMs(computed.transitionDuration || '');

        if (!behavior.includes('allow-discrete') || durationMs <= 0) {
            return null;
        }

        if (hasCustomVisualTransition(computed.transitionProperty || '') || hasCustomKeyframeAnimation(computed.animationName || '')) {
            return null;
        }

        const isOpen = drawer.classList.contains('openDrawer');
        const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 900;

        if (isOpen && prevMode === TOP_NAV_DRAWER_MOTION_MODE_NO_STALL) {
            return TOP_NAV_DRAWER_MOTION_MODE_NO_STALL;
        }

        if (isDrawerHeightLocked(computed, isOpen, viewportHeight)) {
            return TOP_NAV_DRAWER_MOTION_MODE_NO_STALL;
        }

        return replaceStockHeightTransition ? TOP_NAV_DRAWER_MOTION_MODE_GPU_ENTER : null;
    } finally {
        if (prevMode !== null) {
            drawer.setAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR, prevMode);
        }
    }
}

function isTransparentCssColor(colorValue) {
    if (typeof colorValue !== 'string') {
        return false;
    }
    const s = colorValue.trim().toLowerCase();
    if (s === 'transparent') return true;
    const comma = s.match(/^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([0-9.]+)\s*\)$/);
    if (comma) return parseFloat(comma[1]) === 0;
    const slash = s.match(/^rgba?\([^/]+\/\s*([0-9.]+%?)\s*\)$/);
    return Boolean(slash && parseFloat(slash[1]) === 0);
}

function hasBackgroundClipText(computed) {
    const clip = (computed?.backgroundClip || '').toLowerCase();
    const webkitClip = (computed?.webkitBackgroundClip || '').toLowerCase();
    return clip.includes('text') || webkitClip.includes('text');
}

function isTransitionAll(transitionProperty) {
    return typeof transitionProperty === 'string'
        && transitionProperty.split(',').some(p => p.trim().toLowerCase() === 'all');
}

function shouldFixTopNavIconClipTransition(icon) {
    if (!(icon instanceof Element) || typeof window.getComputedStyle !== 'function') {
        return false;
    }

    const hadAttr = icon.hasAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR);
    if (hadAttr) {
        icon.removeAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR);
    }

    try {
        const computed = window.getComputedStyle(icon);
        if (parseMaxDurationMs(computed.transitionDuration || '') <= 0 || !isTransitionAll(computed.transitionProperty || '')) {
            return false;
        }

        if (icon.classList.contains('openIcon')) {
            return hasBackgroundClipText(computed) && isTransparentCssColor(computed.color || '');
        }

        const parent = icon.parentElement;
        if (!parent) {
            return false;
        }

        const probe = document.createElement('span');
        probe.className = 'drawer-icon openIcon';
        probe.setAttribute('aria-hidden', 'true');
        probe.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:0;height:0;overflow:hidden;pointer-events:none;visibility:hidden;';
        parent.appendChild(probe);

        try {
            const openComputed = window.getComputedStyle(probe);
            return hasBackgroundClipText(openComputed) && isTransparentCssColor(openComputed.color || '');
        } finally {
            probe.remove();
        }
    } finally {
        if (hadAttr) {
            icon.setAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR, '1');
        }
    }
}

function installTopNavDrawerOptimizationStyle() {
    let style = document.getElementById(TOP_NAV_DRAWER_OPTIMIZATION_STYLE_ID);
    if (!style) {
        style = document.createElement('style');
        style.id = TOP_NAV_DRAWER_OPTIMIZATION_STYLE_ID;
        document.head.append(style);
    }

    // 说明：
    // 1. no-stall 模式：锁高或 height: auto 的抽屉跳过 250ms 空转假死（瞬开瞬关）。
    // 2. gpu-enter 模式：原版纯 height + display 逐帧重排抽屉，去掉 height 过渡改用纯 CSS 瞬时展开+收起，
    //    并在打开时使用原生 @starting-style 触发极轻量的纯 GPU 过渡（opacity 0→1，110ms ease-out，不碰 translate，
    //    不用 JS 开关属性，不用 keyframes，彻底杜绝任何闪烁与异步重播！）。
    //    关闭时不含 allow-discrete（transition 仅作用在 .openDrawer 上），所以移除 .openDrawer 瞬间 4.5ms 收起。
    // 3. 底部左侧两个弹出菜单（#options、#extensionsMenu）：同样用原生 @starting-style 纯 GPU 淡入，
    //    替换 jQuery fadeIn/fadeOut 的主线程 13ms 定时逐帧写 inline opacity，并在关闭时瞬时隐藏。
    // 4. 渐变文字图标（background-clip: text + color: transparent + ST 默认 transition: all）收窄过渡属性，
    //    消除失去焦点/移开鼠标时因 color 延迟过渡导致的图标闪白消失。
    // 5. 背景缩略图网格启用 content-visibility: auto 跳过屏外缩略图排版绘制。
    const extraRules = settings.topNavDrawerOptimizationEnabled
        ? `
#options[${BOTTOM_POPUP_MENU_OPEN_ATTR}="1"],
#extensionsMenu[${BOTTOM_POPUP_MENU_OPEN_ATTR}="1"] {
    transition: opacity 110ms ease-out !important;
    @starting-style {
        opacity: 0;
    }
}

body.reduced-motion #options[${BOTTOM_POPUP_MENU_OPEN_ATTR}="1"],
body.reduced-motion #extensionsMenu[${BOTTOM_POPUP_MENU_OPEN_ATTR}="1"] {
    transition: none !important;
}

@media (prefers-reduced-motion: reduce) {
    #options[${BOTTOM_POPUP_MENU_OPEN_ATTR}="1"],
    #extensionsMenu[${BOTTOM_POPUP_MENU_OPEN_ATTR}="1"] {
        transition: none !important;
    }
}

${TOP_NAV_ICON_SELECTOR}[${TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR}="1"] {
    transition-property: opacity, transform, filter !important;
}

${TOP_NAV_BACKGROUND_ITEM_SELECTOR} {
    content-visibility: auto;
    contain-intrinsic-size: auto 100px;
}
`
        : '';

    style.textContent = `
${TOP_NAV_DRAWER_SELECTOR}[${TOP_NAV_DRAWER_MOTION_MODE_ATTR}="${TOP_NAV_DRAWER_MOTION_MODE_NO_STALL}"],
${TOP_NAV_DRAWER_SELECTOR}[${TOP_NAV_DRAWER_MOTION_MODE_ATTR}="${TOP_NAV_DRAWER_MOTION_MODE_GPU_ENTER}"] {
    transition: none !important;
    transition-behavior: normal !important;
    animation: none !important;
}

${TOP_NAV_DRAWER_SELECTOR}[${TOP_NAV_DRAWER_MOTION_MODE_ATTR}="${TOP_NAV_DRAWER_MOTION_MODE_GPU_ENTER}"].openDrawer {
    transition: opacity 110ms ease-out !important;
    @starting-style {
        opacity: 0;
    }
}

body.reduced-motion ${TOP_NAV_DRAWER_SELECTOR}[${TOP_NAV_DRAWER_MOTION_MODE_ATTR}="${TOP_NAV_DRAWER_MOTION_MODE_GPU_ENTER}"].openDrawer {
    transition: none !important;
}

@media (prefers-reduced-motion: reduce) {
    ${TOP_NAV_DRAWER_SELECTOR}[${TOP_NAV_DRAWER_MOTION_MODE_ATTR}="${TOP_NAV_DRAWER_MOTION_MODE_GPU_ENTER}"].openDrawer {
        transition: none !important;
    }
}
${extraRules}`;
}

function clearAllTopNavAttrs() {
    document.querySelectorAll(`[${TOP_NAV_DRAWER_MOTION_MODE_ATTR}]`).forEach(el => {
        el.removeAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR);
    });
    document.querySelectorAll(`[${TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR}]`).forEach(el => {
        el.removeAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR);
    });
    document.querySelectorAll(`[${BOTTOM_POPUP_MENU_OPEN_ATTR}]`).forEach(el => {
        el.removeAttribute(BOTTOM_POPUP_MENU_OPEN_ATTR);
    });
}

function isBottomPopupMenuCollection(collection) {
    if (!collection || typeof collection.length !== 'number' || collection.length === 0) {
        return false;
    }

    for (let i = 0; i < collection.length; i++) {
        const el = collection[i];
        if (!(el instanceof Element) || !BOTTOM_POPUP_MENU_ID_SET.has(el.id)) {
            return false;
        }
    }

    return true;
}

function extractJqueryFadeCallback(args) {
    const [first, second, third] = args;
    if (typeof first === 'function') return first;
    if (first && typeof first === 'object' && typeof first.complete === 'function') return first.complete;
    if (typeof second === 'function') return second;
    if (typeof third === 'function') return third;
    return null;
}

function openBottomPopupMenuFast(el) {
    if (typeof globalThis.jQuery === 'function') {
        globalThis.jQuery(el).stop(true, false);
    }
    el.style.removeProperty('opacity');
    el.style.removeProperty('display');
    if (typeof window.getComputedStyle === 'function' && window.getComputedStyle(el).display === 'none') {
        el.style.display = 'flex';
    }
    el.setAttribute(BOTTOM_POPUP_MENU_OPEN_ATTR, '1');
}

function closeBottomPopupMenuFast(el) {
    if (typeof globalThis.jQuery === 'function') {
        globalThis.jQuery(el).stop(true, false);
    }
    el.removeAttribute(BOTTOM_POPUP_MENU_OPEN_ATTR);
    el.style.removeProperty('opacity');
    el.style.display = 'none';
}

function installBottomPopupMenuPatch(state) {
    const jq = globalThis.jQuery;
    if (!jq?.fn) {
        return;
    }

    if (typeof jq.fn.fadeIn === 'function' && !state.patchedBottomFadeIn) {
        const originalFadeIn = jq.fn.fadeIn;

        function patchedBottomFadeIn(...args) {
            if (isTopNavDrawerOptimizationActive() && state.enabled && isBottomPopupMenuCollection(this)) {
                const complete = extractJqueryFadeCallback(args);
                for (let i = 0; i < this.length; i++) {
                    const el = this[i];
                    openBottomPopupMenuFast(el);
                    if (complete) {
                        complete.call(el);
                    }
                }
                return this;
            }
            return originalFadeIn.apply(this, args);
        }

        patchedBottomFadeIn.__baiBaiToolkitBottomPopupPatched = true;
        patchedBottomFadeIn.__baiBaiToolkitOriginalFadeIn = originalFadeIn;
        Object.assign(patchedBottomFadeIn, originalFadeIn);

        state.originalBottomFadeIn = originalFadeIn;
        state.patchedBottomFadeIn = patchedBottomFadeIn;
        jq.fn.fadeIn = patchedBottomFadeIn;
    }

    if (typeof jq.fn.fadeOut === 'function' && !state.patchedBottomFadeOut) {
        const originalFadeOut = jq.fn.fadeOut;

        function patchedBottomFadeOut(...args) {
            if (isTopNavDrawerOptimizationActive() && state.enabled && isBottomPopupMenuCollection(this)) {
                const complete = extractJqueryFadeCallback(args);
                for (let i = 0; i < this.length; i++) {
                    const el = this[i];
                    closeBottomPopupMenuFast(el);
                    if (complete) {
                        complete.call(el);
                    }
                }
                return this;
            }
            return originalFadeOut.apply(this, args);
        }

        patchedBottomFadeOut.__baiBaiToolkitBottomPopupPatched = true;
        patchedBottomFadeOut.__baiBaiToolkitOriginalFadeOut = originalFadeOut;
        Object.assign(patchedBottomFadeOut, originalFadeOut);

        state.originalBottomFadeOut = originalFadeOut;
        state.patchedBottomFadeOut = patchedBottomFadeOut;
        jq.fn.fadeOut = patchedBottomFadeOut;
    }

    // 同步当前已经打开的底部菜单（例如刚打开设置页时开关被开启）
    document.querySelectorAll(BOTTOM_POPUP_MENU_SELECTOR).forEach(el => {
        if (el.style.display !== 'none' && typeof window.getComputedStyle === 'function' && window.getComputedStyle(el).display !== 'none') {
            el.setAttribute(BOTTOM_POPUP_MENU_OPEN_ATTR, '1');
        }
    });
}

function restoreBottomPopupMenuPatch(state) {
    const jq = globalThis.jQuery;
    if (jq?.fn) {
        if (state.patchedBottomFadeIn && jq.fn.fadeIn === state.patchedBottomFadeIn) {
            jq.fn.fadeIn = state.originalBottomFadeIn;
        }
        if (state.patchedBottomFadeOut && jq.fn.fadeOut === state.patchedBottomFadeOut) {
            jq.fn.fadeOut = state.originalBottomFadeOut;
        }
    }

    state.originalBottomFadeIn = null;
    state.patchedBottomFadeIn = null;
    state.originalBottomFadeOut = null;
    state.patchedBottomFadeOut = null;
}

function syncTopNavIcons(state) {
    if (!settings.topNavDrawerOptimizationEnabled || !state.enabled) {
        document.querySelectorAll(`[${TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR}]`).forEach(el => {
            el.removeAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR);
        });
        return;
    }

    const icons = Array.from(document.querySelectorAll(TOP_NAV_ICON_SELECTOR));
    if (!icons.length) {
        return;
    }

    const probeIcon = icons.find(el => !el.classList.contains('openIcon')) || icons[0];
    const shouldFix = Boolean(probeIcon && shouldFixTopNavIconClipTransition(probeIcon));

    for (const icon of icons) {
        if (shouldFix) {
            if (icon.getAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR) !== '1') {
                icon.setAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR, '1');
            }
        } else if (icon.hasAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR)) {
            icon.removeAttribute(TOP_NAV_ICON_FIX_CLIP_TRANSITION_ATTR);
        }
    }
}

function syncAllTopNavDrawers(state) {
    if (!isTopNavDrawerOptimizationActive() || !state.enabled) {
        clearAllTopNavAttrs();
        return;
    }

    const managedDrawers = getManagedTopNavDrawers();
    if (!managedDrawers.length) {
        if (!state.retryTimer) {
            state.retryTimer = setTimeout(() => {
                state.retryTimer = null;
                if (isTopNavDrawerOptimizationActive() && state.enabled) {
                    syncAllTopNavDrawers(state);
                }
            }, 1000);
        }
        return;
    }

    const managedSet = new Set(managedDrawers);
    document.querySelectorAll(`[${TOP_NAV_DRAWER_MOTION_MODE_ATTR}]`).forEach(el => {
        if (!managedSet.has(el)) {
            el.removeAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR);
        }
    });

    const replaceStock = Boolean(settings.topNavDrawerOptimizationEnabled);
    for (const drawer of managedDrawers) {
        const mode = resolveTopNavDrawerMotionMode(drawer, { replaceStockHeightTransition: replaceStock });
        if (mode) {
            if (drawer.getAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR) !== mode) {
                drawer.setAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR, mode);
            }
        } else if (drawer.hasAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR)) {
            drawer.removeAttribute(TOP_NAV_DRAWER_MOTION_MODE_ATTR);
        }
    }

    syncTopNavIcons(state);
}

function scheduleTopNavSync(state, delayMs = 120) {
    if (state.syncTimer) {
        clearTimeout(state.syncTimer);
    }
    state.syncTimer = setTimeout(() => {
        state.syncTimer = null;
        if (isTopNavDrawerOptimizationActive() && state.enabled) {
            syncAllTopNavDrawers(state);
        }
    }, delayMs);
}

function installTopNavObservers(state) {
    // 1. 仅监听主题自定义样式 #custom-style 的变化（切换主题 / 编辑自定义 CSS），
    //    不再监听无关插件往 head 注入的局部 <style>，既轻量又避免多余重算。
    if (!state.themeStyleObserver && document.head) {
        state.themeStyleObserver = new MutationObserver((mutations) => {
            if (!isTopNavDrawerOptimizationActive() || !state.enabled) {
                return;
            }
            for (const m of mutations) {
                const target = m.target;
                if (
                    (target instanceof Element && target.id === CUSTOM_CSS_STYLE_ID)
                    || target?.parentElement?.id === CUSTOM_CSS_STYLE_ID
                ) {
                    scheduleTopNavSync(state, 120);
                    return;
                }
                for (const node of [...m.addedNodes, ...m.removedNodes]) {
                    if (node instanceof Element && node.id === CUSTOM_CSS_STYLE_ID) {
                        scheduleTopNavSync(state, 120);
                        return;
                    }
                }
            }
        });

        state.themeStyleObserver.observe(document.head, {
            childList: true,
            subtree: true,
            characterData: true,
        });
    }

    // 2. 监听顶栏直接子元素增删（兼容第三方扩展晚挂载的顶栏抽屉）
    if (!state.holderObserver) {
        const holder = document.querySelector(TOP_NAV_HOLDER_SELECTOR);
        if (holder) {
            state.holderObserver = new MutationObserver(() => {
                if (isTopNavDrawerOptimizationActive() && state.enabled) {
                    scheduleTopNavSync(state, 150);
                }
            });
            state.holderObserver.observe(holder, { childList: true });
        }
    }

    // 3. 窗口尺寸变化跨过移动端断点（如 <=1000px）时复检
    if (!state.windowResizeHandler) {
        state.windowResizeHandler = () => {
            if (isTopNavDrawerOptimizationActive() && state.enabled) {
                scheduleTopNavSync(state, 150);
            }
        };
        window.addEventListener('resize', state.windowResizeHandler, { passive: true });
    }
}

function applyTopNavDrawerOptimization() {
    if (isTopNavDrawerOptimizationActive()) {
        installTopNavDrawerOptimization();
    } else {
        restoreTopNavDrawerOptimization();
    }
}

function installTopNavDrawerOptimization() {
    const state = getTopNavDrawerOptimizationState();
    state.enabled = true;

    installTopNavDrawerOptimizationStyle();
    installBottomPopupMenuPatch(state);
    installTopNavObservers(state);
    syncAllTopNavDrawers(state);
}

function restoreTopNavDrawerOptimization() {
    const state = getTopNavDrawerOptimizationState();
    state.enabled = false;

    if (state.syncTimer) {
        clearTimeout(state.syncTimer);
        state.syncTimer = null;
    }
    if (state.retryTimer) {
        clearTimeout(state.retryTimer);
        state.retryTimer = null;
    }

    state.themeStyleObserver?.disconnect();
    state.themeStyleObserver = null;

    state.holderObserver?.disconnect();
    state.holderObserver = null;

    if (state.windowResizeHandler) {
        window.removeEventListener('resize', state.windowResizeHandler);
        state.windowResizeHandler = null;
    }

    restoreBottomPopupMenuPatch(state);
    clearAllTopNavAttrs();
    document.getElementById(TOP_NAV_DRAWER_OPTIMIZATION_STYLE_ID)?.remove();
}

export {
    applyTopNavDrawerOptimization,
    approxLengthPx,
    getTopNavDrawerOptimizationState,
    hasBackgroundClipText,
    hasCustomKeyframeAnimation,
    hasCustomVisualTransition,
    installTopNavDrawerOptimization,
    isDrawerHeightLocked,
    isTransitionAll,
    isTransparentCssColor,
    parseMaxDurationMs,
    resolveTopNavDrawerMotionMode,
    restoreTopNavDrawerOptimization,
    shouldFixTopNavIconClipTransition,
    syncAllTopNavDrawers,
};
