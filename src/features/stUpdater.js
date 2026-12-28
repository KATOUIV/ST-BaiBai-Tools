import { getRequestHeaders } from '@sillytavern/script';
import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '@sillytavern/scripts/popup';
import { BAIBAOKU_ST_UPDATER_URL, LOG_PREFIX } from './constants.js';

const EVENT_NAMESPACE = '.baiBaiToolkitStUpdater';
const STATUS_TIMEOUT_MS = 20_000;
const JOB_POLL_INTERVAL_MS = 900;
const OTHER_MODIFIED_DEFAULT_MESSAGE = '其他插件也修改过酒馆文件，更新酒馆需要恢复这些文件为酒馆原版，是否确认';

function createJobId() {
    const rand = Math.random().toString(36).slice(2, 10);
    return `st_${Date.now().toString(36)}_${rand}`;
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function fetchStUpdaterApi(path, { method = 'GET', body = null, timeoutMs = 0, jobId = null } = {}) {
    const controller = timeoutMs > 0 ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
        const headers = new Headers(getRequestHeaders());
        if (method !== 'GET' && !headers.has('content-type')) {
            headers.set('content-type', 'application/json');
        }
        if (jobId) {
            headers.set('x-baibaoku-job', jobId);
        }

        const response = await fetch(`${BAIBAOKU_ST_UPDATER_URL}/${path}`, {
            method,
            headers,
            cache: 'no-store',
            body: body !== null ? JSON.stringify(body) : undefined,
            signal: controller?.signal,
        });

        const payload = await response.json().catch(() => null);
        if (response.status === 404 && !payload?.error?.code) {
            const err = new Error('当前柏宝库版本不支持更新酒馆，请先更新柏宝库。');
            err.unsupported = true;
            throw err;
        }
        if (!response.ok || payload?.ok !== true) {
            const err = new Error(payload?.error?.message || `HTTP ${response.status}`);
            err.code = payload?.error?.code || null;
            err.hint = payload?.error?.hint || null;
            throw err;
        }
        return payload.data;
    } catch (error) {
        if (error?.name === 'AbortError') {
            const err = new Error('检查酒馆更新超时，请稍后再试。');
            err.code = 'TIMEOUT';
            throw err;
        }
        throw error;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function setStatusLine(container, text, { isError = false, isSuccess = false } = {}) {
    const el = container.find('#bai_bai_toolkit_st_update_status');
    if (!el.length) return;
    if (!text) {
        el.text('').hide();
        return;
    }
    el.text(text).show();
    el.each((_, node) => {
        if (!node?.style) return;
        if (isError) {
            node.style.setProperty('color', '#ff4d4f', 'important');
        } else if (isSuccess) {
            node.style.setProperty('color', 'var(--SmartThemeQuoteColor)', 'important');
        } else {
            node.style.removeProperty('color');
        }
    });
}

function setButtonsBusy(container, busy) {
    const btn = container.find('#bai_bai_toolkit_st_update_button');
    btn.toggleClass('disabled', Boolean(busy));
    btn.data('busy', Boolean(busy));
    const icon = btn.find('i');
    if (busy) {
        icon.removeClass('fa-cloud-arrow-down').addClass('fa-spinner fa-spin');
    } else {
        icon.removeClass('fa-spinner fa-spin').addClass('fa-cloud-arrow-down');
    }
}

function formatVersionSummary(info) {
    const parts = [];
    if (info?.currentVersion) parts.push(`v${info.currentVersion}`);
    if (info?.branch) parts.push(info.branch);
    return parts.join(' · ');
}

function formatVersionUpgradeHint(fromVersion, toVersion, fromCommit, toCommit) {
    const curVer = String(fromVersion || '').trim();
    const nextVer = String(toVersion || '').trim();
    if (curVer && nextVer) {
        if (curVer !== nextVer) {
            return `（v${curVer} → v${nextVer}）`;
        }
        return `（v${nextVer} 补丁更新）`;
    }
    if (nextVer) {
        return `（v${nextVer}）`;
    }
    if (fromCommit && toCommit) {
        return `（${fromCommit} → ${toCommit}）`;
    }
    return '';
}

function formatJobProgress(job) {
    if (!job) return '';
    const msg = String(job.message || '').trim();
    const percent = typeof job.progress?.percent === 'number' ? ` ${job.progress.percent}%` : '';
    return msg ? `${msg}${percent}` : '';
}

async function runUpdateWithPolling(container, { confirmResetOthers = false } = {}) {
    const jobId = createJobId();
    let stopped = false;

    const pollTimer = setInterval(async () => {
        if (stopped) return;
        try {
            const job = await fetchStUpdaterApi(`jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 5000 });
            if (stopped || !job) return;
            const progressText = formatJobProgress(job);
            if (progressText) {
                setStatusLine(container, progressText);
            }
        } catch {
            // 轮询失败忽略，等待主请求返回
        }
    }, JOB_POLL_INTERVAL_MS);

    try {
        return await fetchStUpdaterApi('update', {
            method: 'POST',
            body: { confirmResetOthers },
            jobId,
        });
    } finally {
        stopped = true;
        clearInterval(pollTimer);
    }
}

async function confirmResetOtherFilesPopup(message) {
    const text = message || OTHER_MODIFIED_DEFAULT_MESSAGE;
    const result = await callGenericPopup(
        `<p>${escapeHtml(text)}</p>`,
        POPUP_TYPE.CONFIRM,
        '',
        {
            okButton: '确认更新',
            cancelButton: '取消',
        },
    );
    return result === POPUP_RESULT.AFFIRMATIVE || result === true;
}

async function handleUpdateSillyTavernClick(container) {
    const btn = container.find('#bai_bai_toolkit_st_update_button');
    if (btn.data('busy')) {
        return;
    }

    setButtonsBusy(container, true);
    setStatusLine(container, '正在检查酒馆更新...');

    try {
        const status = await fetchStUpdaterApi('status', { timeoutMs: STATUS_TIMEOUT_MS });
        if (!status?.supported) {
            const reason = status?.reason || '当前酒馆环境不支持自动更新。';
            setStatusLine(container, reason, { isError: true });
            toastr.warning(reason, '无法更新酒馆');
            return;
        }

        if (!status.isAdmin) {
            const reason = '只有管理员可以更新酒馆。';
            setStatusLine(container, reason, { isError: true });
            toastr.warning(reason, '无法更新酒馆');
            return;
        }

        const versionSummary = formatVersionSummary(status);
        if (status.isUpToDate) {
            setStatusLine(container, `酒馆已是最新版本${versionSummary ? `（${versionSummary}）` : ''}`, { isSuccess: true });
            toastr.info('酒馆已经是最新版本。');
            return;
        }

        let confirmResetOthers = false;
        if (status.hasOtherModifications) {
            setStatusLine(container, '等待确认恢复其他插件修改的文件...');
            const confirmed = await confirmResetOtherFilesPopup(status.confirmMessage);
            if (!confirmed) {
                setStatusLine(container, '已取消更新酒馆。');
                return;
            }
            confirmResetOthers = true;
        } else {
            const targetHint = formatVersionUpgradeHint(
                status.currentVersion,
                status.latestVersion,
                status.currentCommit,
                status.latestCommit,
            );
            const confirmed = await callGenericPopup(
                `<p>检测到酒馆有新版本${escapeHtml(targetHint)}，是否立即更新？</p>`,
                POPUP_TYPE.CONFIRM,
                '',
                {
                    okButton: '立即更新',
                    cancelButton: '取消',
                },
            );
            if (!(confirmed === POPUP_RESULT.AFFIRMATIVE || confirmed === true)) {
                setStatusLine(container, '已取消更新酒馆。');
                return;
            }
        }

        setStatusLine(container, '正在更新酒馆...');
        let result = await runUpdateWithPolling(container, { confirmResetOthers });

        if (result?.needsConfirm && !confirmResetOthers) {
            setStatusLine(container, '等待确认恢复其他插件修改的文件...');
            const confirmed = await confirmResetOtherFilesPopup(result.message);
            if (!confirmed) {
                setStatusLine(container, '已取消更新酒馆。');
                return;
            }
            setStatusLine(container, '正在恢复文件并更新酒馆...');
            result = await runUpdateWithPolling(container, { confirmResetOthers: true });
        }

        if (result?.upToDate) {
            const msg = result.message || '酒馆已经是最新版本。';
            setStatusLine(container, msg, { isSuccess: true });
            toastr.info(msg);
            return;
        }

        if (result?.updated) {
            const versionHint = formatVersionUpgradeHint(
                result.fromVersion,
                result.toVersion,
                result.fromCommit,
                result.toCommit,
            );
            const warningList = Array.isArray(result.warnings) ? result.warnings.filter(Boolean) : [];
            const summary = `已更新${versionHint}，请重启酒馆服务端使更新生效。`;
            setStatusLine(container, summary, { isSuccess: true });

            const warningHtml = warningList.length > 0
                ? `<p style="opacity:0.85;">${warningList.map(escapeHtml).join('<br>')}</p>`
                : '';
            await callGenericPopup(
                `<div>
                    <h3>酒馆更新完成</h3>
                    <p>${escapeHtml(summary)}</p>
                    <p style="opacity:0.85;">注意：需要重启酒馆后台进程（不是仅刷新网页）。</p>
                    ${warningHtml}
                </div>`,
                POPUP_TYPE.TEXT,
                '',
                { okButton: '知道了' },
            );
            return;
        }

        setStatusLine(container, '更新未完成，请稍后重试。', { isError: true });
    } catch (error) {
        const msg = String(error?.message || error || '更新酒馆失败');
        const hint = error?.hint ? ` ${error.hint}` : '';
        setStatusLine(container, msg, { isError: true });
        toastr.error(`${msg}${hint}`, '更新酒馆失败');
        console.warn(`${LOG_PREFIX} SillyTavern update failed:`, error);
    } finally {
        setButtonsBusy(container, false);
    }
}

function initializeStUpdaterPanel(container) {
    const btn = container.find('#bai_bai_toolkit_st_update_button');
    if (!btn.length) {
        return;
    }

    btn.off(`click${EVENT_NAMESPACE}`)
        .on(`click${EVENT_NAMESPACE}`, () => {
            void handleUpdateSillyTavernClick(container);
        });
}

export {
    initializeStUpdaterPanel,
};
