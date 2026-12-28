// 内置柏宝砚入口:由柏宝箱 src/floorManager.js 按「新版楼层管理器」开关启停。
// 与独立版的区别:不注入自己的魔法棒菜单(共用柏宝箱的「楼层管理器」入口)、
// 不做独立更新检查、Vue App 第一次打开时才挂载(开了悬浮球则启动即挂载)。
import App from '@pen/App.vue';
import { initializePenSettings, penSettings } from '@pen/api/settings';
import { initializeSharedChannels } from '@pen/api/sharedChannels';
import { bindEditButtons, unbindEditButtons } from '@pen/editButton';
import { openPenFromMenu } from '@pen/menu';
import { closePen, ui } from '@pen/state/ui';
import { guardEditableArrowKeys } from '@pen/st/keyboard';
import { versionedAssetUrl } from '@pen/version';
import '@pen/styles/base.css';
import '@pen/styles/theme.css';
import { createApp, watch, type App as VueApp } from 'vue';

// 与独立版同名:二者由 floorManager 保证不会同时运行
const HOST_ID = 'bby-app-host';
const PRELOAD_STYLE_ID = 'bby-pen-css-preload';

let started = false;
let app: VueApp | null = null;
let cachedCssText: string | null = null;
let cssPrefetchPromise: Promise<string | null> | null = null;

function getStylesheetUrl(): string {
  return versionedAssetUrl('./index.css', import.meta.url);
}

/**
 * 尽早预热 dist/index.css：
 * 1. 向 head 挂 preload 提示浏览器尽早拉取；
 * 2. 异步 fetch 缓存纯文本，首次打开挂载 Shadow DOM 时可直接同步塞 <style>，
 *    彻底省去 Shadow DOM 内 <link> 重新加载导致的无样式文字闪烁（FOUC）。
 */
function preloadStylesheet(): Promise<string | null> {
  if (cachedCssText !== null) return Promise.resolve(cachedCssText);
  if (cssPrefetchPromise) return cssPrefetchPromise;

  const url = getStylesheetUrl();
  if (document.head && !document.getElementById(PRELOAD_STYLE_ID)) {
    const preload = document.createElement('link');
    preload.id = PRELOAD_STYLE_ID;
    preload.rel = 'preload';
    preload.as = 'style';
    preload.href = url;
    document.head.appendChild(preload);
  }

  cssPrefetchPromise = fetch(url)
    .then(response => (response.ok ? response.text() : null))
    .then(text => {
      if (text) cachedCssText = text;
      return cachedCssText;
    })
    .catch(() => null);
  return cssPrefetchPromise;
}

function ensureMounted(): void {
  if (app) return;
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = HOST_ID;
    document.body.appendChild(host);
  }

  host.style.setProperty('display', 'contents', 'important');
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  shadow.textContent = '';
  guardEditableArrowKeys(shadow);

  const container = document.createElement('div');

  if (cachedCssText !== null) {
    // 样式已在内存中：同步注入 <style>，挂载第一帧就有完整样式，零闪烁
    const style = document.createElement('style');
    style.textContent = cachedCssText;
    shadow.appendChild(style);
  } else {
    // 极端情况（用户刚进页面就秒点打开，预拉还没回来）：先隐藏容器等 <link> 就绪再亮出，
    // 防止在 Shadow Root 中闪出整页未排版纯文本
    container.style.display = 'none';
    const reveal = () => {
      container.style.removeProperty('display');
    };
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = getStylesheetUrl();
    link.addEventListener('load', reveal, { once: true });
    link.addEventListener('error', reveal, { once: true });
    shadow.appendChild(link);
    // 兜底：避免某些环境下 load 不触发导致永久隐藏
    window.setTimeout(reveal, 1500);
  }

  shadow.appendChild(container);
  app = createApp(App);
  app.mount(container);
}

export function startPen(): void {
  if (started) return;
  started = true;
  bindEditButtons();
  void preloadStylesheet();
  void Promise.all([initializeSharedChannels(), initializePenSettings()]).then(syncMount);
}

export function stopPen(): void {
  if (!started) return;
  started = false;
  unbindEditButtons();
  closePen();
  app?.unmount();
  app = null;
  document.getElementById(HOST_ID)?.remove();
  document.getElementById(PRELOAD_STYLE_ID)?.remove();
}

export function openPenWindow(): void {
  startPen();
  openPenFromMenu();
}

// 菜单和编辑区按钮都只改 ui 状态;第一次打开时在这里同步挂载 App。
// openPen/openFloorPicker 最后才置 ui.open,此时其余状态已就绪。
// 开了悬浮球则设置读完就挂载(悬浮球在 App 里,要跟主题)。
function syncMount(): void {
  if (started && (ui.open || penSettings.showOrb)) ensureMounted();
}

watch(() => ui.open || penSettings.showOrb, syncMount, { flush: 'sync' });

window.addEventListener('pagehide', () => app?.unmount(), { once: true });
