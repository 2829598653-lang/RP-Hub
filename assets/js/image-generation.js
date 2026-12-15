// Image-generation provider bridge.
//
// The original RP-Hub integration talks to STA1N/NAI's private job API.  Nonbiri
// exposes an OpenAI-compatible Images API instead, so it needs a real POST with a
// Bearer key and can return either a URL, base64 JSON, or image bytes.
(function () {
    'use strict';

    const PROVIDERS = Object.freeze({
        nonbiri: Object.freeze({
            id: 'nonbiri',
            label: 'NonbiriAPI（OpenAI 兼容）',
            shortLabel: 'NonbiriAPI',
            baseUrl: 'https://nonbiri.sweet-home.io/v1',
            consoleUrl: 'https://nonbiri.sweet-home.io/',
            auth: 'bearer'
        }),
        sta1n: Object.freeze({
            id: 'sta1n',
            label: 'STA1N / NAI（旧接口）',
            shortLabel: 'STA1N / NAI',
            baseUrl: 'https://nai.sta1n.cn',
            consoleUrl: 'https://www.qianxun1688.com/links/D07F549B',
            auth: 'legacy'
        })
    });

    const DEFAULT_PROVIDER_ID = 'nonbiri';
    const PROVIDER_OPTIONS = Object.freeze(Object.values(PROVIDERS).map(({ id, label }) => ({ value: id, label })));
    const OPENAI_IMAGE_SIZES = Object.freeze({
        '竖图': '1024x1536',
        '横图': '1536x1024',
        '方图': '1024x1024',
        portrait: '1024x1536',
        landscape: '1536x1024',
        square: '1024x1024'
    });

    const getProvider = (providerId) => PROVIDERS[providerId] || PROVIDERS[DEFAULT_PROVIDER_ID];

    const cleanBaseUrl = (value) => String(value || '').trim().replace(/\/+$/, '');

    const parseHttpUrl = (value, label) => {
        const raw = String(value || '').trim();
        if (!raw) throw new Error(`请先填写${label}`);
        let url;
        try {
            url = new URL(raw);
        } catch {
            throw new Error(`${label}格式无效，请填写以 http:// 或 https:// 开头的完整地址`);
        }
        if (!['http:', 'https:'].includes(url.protocol)) {
            throw new Error(`${label}只支持 http:// 或 https:// 地址`);
        }
        url.hash = '';
        return url;
    };

    // Accept either an API base (for example https://host/v1) or a complete
    // /images/generations URL.  This keeps the setting forgiving when users
    // copy different address formats from a provider's console.
    const resolveImageApiUrl = (value) => {
        const url = parseHttpUrl(value, '生图接口地址');
        let pathname = url.pathname.replace(/\/+$/, '');
        if (!/\/images\/generations$/i.test(pathname)) {
            pathname = `${pathname}/images/generations`.replace(/\/{2,}/g, '/');
        }
        url.pathname = pathname;
        return url.href;
    };

    const resolveModelsApiUrl = (value) => {
        const url = new URL(resolveImageApiUrl(value));
        url.pathname = url.pathname.replace(/\/images\/generations$/i, '/models');
        return url.href;
    };

    const buildEndpoint = (providerId, path) => {
        const provider = getProvider(providerId);
        return `${cleanBaseUrl(provider.baseUrl)}/${String(path || '').replace(/^\/+/, '')}`;
    };

    const normalizeSize = (size) => OPENAI_IMAGE_SIZES[String(size || '').trim()] || '';

    const buildPrompt = (tag, extra = '') => {
        const promptParts = [tag, extra]
            .map(value => String(value || '').trim())
            .filter(Boolean);
        // A comma is already present when the caller supplies artist tags with
        // trailing commas.  Joining with ", " keeps both formats tidy.
        return promptParts.join(', ').replace(/,\s*,+/g, ', ').replace(/\s+/g, ' ').trim();
    };

    const extractErrorMessage = (payload, fallback = '') => {
        if (!payload) return fallback;
        if (typeof payload === 'string') return payload.trim() || fallback;
        const candidates = [
            payload.error?.message,
            payload.error?.error?.message,
            payload.error?.detail,
            payload.message,
            payload.detail,
            payload.error
        ];
        for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
            if (candidate && typeof candidate === 'object') {
                const nested = extractErrorMessage(candidate, '');
                if (nested) return nested;
            }
        }
        return fallback;
    };

    const parseJsonSafely = (text) => {
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch {
            return null;
        }
    };

    const isImageDataUrl = (value) => /^data:image\/[a-z0-9.+-]+;base64,/i.test(String(value || ''));

    const findImageValue = (payload, depth = 0) => {
        if (!payload || depth > 5) return '';
        if (typeof payload === 'string') {
            const trimmed = payload.trim();
            if (!trimmed) return '';
            if (isImageDataUrl(trimmed) || /^https?:\/\//i.test(trimmed) || /^blob:/i.test(trimmed)) return trimmed;
            return '';
        }
        if (Array.isArray(payload)) {
            for (const item of payload) {
                const found = findImageValue(item, depth + 1);
                if (found) return found;
            }
            return '';
        }
        if (typeof payload !== 'object') return '';

        // Standard OpenAI Images API fields come first.  Some compatible
        // gateways wrap the standard response in one more object.
        const knownKeys = ['url', 'b64_json', 'base64', 'image', 'image_url', 'data', 'images', 'output', 'result'];
        for (const key of knownKeys) {
            if (!Object.prototype.hasOwnProperty.call(payload, key)) continue;
            const value = payload[key];
            if (typeof value === 'string') {
                const trimmed = value.trim();
                if (!trimmed) continue;
                if (isImageDataUrl(trimmed) || /^https?:\/\//i.test(trimmed) || /^blob:/i.test(trimmed)) return trimmed;
                if (key === 'b64_json' || key === 'base64') return `data:image/png;base64,${trimmed}`;
            }
            const found = findImageValue(value, depth + 1);
            if (found) return found;
        }
        return '';
    };

    const extractMarkdownImageUrl = (text) => {
        const markdownMatch = String(text || '').match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i);
        if (markdownMatch) return markdownMatch[1];
        const urlMatch = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
        return urlMatch ? urlMatch[0] : '';
    };

    const extractImageUrl = (payload, rawText = '') => {
        const found = findImageValue(payload);
        if (found) return found;
        return extractMarkdownImageUrl(rawText);
    };

    const makeHeaders = (apiKey, json = true) => {
        const headers = {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json, image/*'
        };
        if (json) headers['Content-Type'] = 'application/json';
        return headers;
    };

    const readResponsePayload = async (response) => {
        const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
        if (contentType.startsWith('image/')) {
            const blob = await response.blob();
            return { blob, payload: null, text: '', contentType };
        }
        const text = await response.text();
        return { blob: null, payload: parseJsonSafely(text), text, contentType };
    };

    const throwIfHttpError = (response, payload, text) => {
        if (response.ok) return;
        const fallback = text ? String(text).slice(0, 500) : `HTTP ${response.status}`;
        const message = extractErrorMessage(payload, fallback);
        const error = new Error(`NonbiriAPI 请求失败（${response.status}）：${message}`);
        error.status = response.status;
        error.providerMessage = message;
        throw error;
    };

    const isSizeRejectedError = (error) => /(?:size|尺寸|分辨率|resolution)/i.test(String(error?.providerMessage || error?.message || ''))
        && /(?:invalid|unsupported|not support|不支持|无效|未知|unknown|must be|allowed)/i.test(String(error?.providerMessage || error?.message || ''));

    const wait = (ms, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason || new DOMException('Operation aborted', 'AbortError'));
            return;
        }
        const timeoutId = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timeoutId);
            reject(signal.reason || new DOMException('Operation aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });

    const resolveStatusUrl = (value, endpoint) => {
        const statusUrl = new URL(String(value || ''), endpoint);
        const apiOrigin = new URL(endpoint).origin;
        if (!['http:', 'https:'].includes(statusUrl.protocol) || statusUrl.origin !== apiOrigin) {
            throw new Error('生图服务返回了不安全的任务查询地址');
        }
        return statusUrl.href;
    };

    const waitForImageJob = async ({ payload, endpoint, apiKey, signal }) => {
        if (!payload?.status_url) throw new Error('生图服务返回了异步任务，但没有提供 status_url');
        const statusUrl = resolveStatusUrl(payload.status_url, endpoint);
        const deadline = Date.now() + 900000;
        while (Date.now() < deadline) {
            await wait(1000, signal);
            const response = await fetch(statusUrl, {
                method: 'GET',
                headers: makeHeaders(apiKey, false),
                signal
            });
            const result = await readResponsePayload(response);
            throwIfHttpError(response, result.payload, result.text);
            const status = String(result.payload?.status || '').toLowerCase();
            if (status === 'failed' || status === 'error' || status === 'cancelled') {
                const message = extractErrorMessage(result.payload, '未知错误');
                throw new Error(`生图任务失败：${message}`);
            }
            if (status === 'succeeded' || status === 'completed' || status === 'done' || result.payload?.data) {
                return result.payload;
            }
        }
        throw new Error('生图任务等待超时（超过 15 分钟）');
    };

    /**
     * Generate one image through Nonbiri's OpenAI-compatible endpoint.
     * @returns {Promise<{url: string, revisedPrompt?: string}>}
     */
    const generateImage = async ({ apiKey, apiUrl, model, prompt, size = '竖图', signal } = {}) => {
        const key = String(apiKey || '').trim();
        const modelId = String(model || '').trim();
        const cleanPrompt = String(prompt || '').trim();
        if (!key) throw new Error('请先在生图设置中填写 NonbiriAPI 密钥');
        const endpoint = resolveImageApiUrl(apiUrl);
        if (!modelId) throw new Error('请先填写 NonbiriAPI 的生图模型 ID（可先获取可用模型）');
        if (!cleanPrompt) throw new Error('生图提示词为空');

        const requestOnce = async (withSize) => {
            const body = { model: modelId, prompt: cleanPrompt, n: 1 };
            const normalizedSize = normalizeSize(size);
            if (withSize && normalizedSize) body.size = normalizedSize;
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: makeHeaders(key, true),
                body: JSON.stringify(body),
                signal
            });
            const { blob, payload, text } = await readResponsePayload(response);
            throwIfHttpError(response, payload, text);

            if (blob) {
                if (!blob.type.startsWith('image/')) throw new Error('NonbiriAPI 返回了未知的二进制内容');
                return { url: URL.createObjectURL(blob), revisedPrompt: '' };
            }
            let finalPayload = payload;
            let finalText = text;
            const status = String(payload?.status || '').toLowerCase();
            if (response.status === 202 || ['queued', 'pending', 'running', 'processing'].includes(status)) {
                finalPayload = await waitForImageJob({ payload, endpoint, apiKey: key, signal });
                finalText = '';
            }
            const url = extractImageUrl(finalPayload, finalText);
            if (!url) {
                const apiMessage = extractErrorMessage(finalPayload, '');
                throw new Error(apiMessage || 'NonbiriAPI 已返回响应，但其中没有可显示的图片（需要 url、b64_json 或图片二进制）');
            }
            return {
                url,
                revisedPrompt: String(finalPayload?.data?.[0]?.revised_prompt || finalPayload?.revised_prompt || '')
            };
        };

        try {
            return await requestOnce(true);
        } catch (error) {
            // OpenAI-compatible gateways differ on whether their image channel
            // accepts a size parameter.  Retry only when the server explicitly
            // rejected the size, and let the channel choose its default.
            if (normalizeSize(size) && isSizeRejectedError(error)) {
                return requestOnce(false);
            }
            throw error;
        }
    };

    const listModels = async ({ apiKey, apiUrl, signal } = {}) => {
        const key = String(apiKey || '').trim();
        if (!key) throw new Error('请先填写 NonbiriAPI 密钥');
        const endpoint = resolveModelsApiUrl(apiUrl);
        const response = await fetch(endpoint, {
            method: 'GET',
            headers: makeHeaders(key, false),
            signal
        });
        const { payload, text } = await readResponsePayload(response);
        throwIfHttpError(response, payload, text);
        const list = Array.isArray(payload?.data)
            ? payload.data
            : (Array.isArray(payload?.models) ? payload.models : (Array.isArray(payload) ? payload : []));
        return [...new Set(list.map(item => {
            if (typeof item === 'string') return item.trim();
            return String(item?.id || item?.name || item?.model || '').trim();
        }).filter(Boolean))];
    };

    const sortImageModelIds = (ids = []) => [...new Set(ids)].sort((a, b) => {
        const aLooksImage = /(?:image|img|dall|flux|stable|diffusion|midjourney|seedream|kolors|imagen|recraft|ideogram|sd[0-9x]|wanx|doubao|jimeng)/i.test(a);
        const bLooksImage = /(?:image|img|dall|flux|stable|diffusion|midjourney|seedream|kolors|imagen|recraft|ideogram|sd[0-9x]|wanx|doubao|jimeng)/i.test(b);
        if (aLooksImage !== bLooksImage) return aLooksImage ? -1 : 1;
        return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
    });

    const testConnection = async ({ apiKey, apiUrl, signal } = {}) => {
        await listModels({ apiKey, apiUrl, signal });
        return true;
    };

    window.RPHubImageGeneration = Object.freeze({
        providers: PROVIDERS,
        providerOptions: PROVIDER_OPTIONS,
        defaultProviderId: DEFAULT_PROVIDER_ID,
        getProvider,
        buildEndpoint,
        resolveImageApiUrl,
        resolveModelsApiUrl,
        normalizeSize,
        buildPrompt,
        generateImage,
        listModels,
        sortImageModelIds,
        testConnection,
        extractErrorMessage
    });
})();
