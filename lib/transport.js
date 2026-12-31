// Standalone WeChat iLink transport.
// Protocol constants, endpoints and headers adapted from @xmanrui/dsh-im
// src/channels/weixin/weixin-api.mjs (MIT, Copyright (c) 2026 xmanrui).
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const QR_BASE_URL = 'https://ilinkai.weixin.qq.com/';
export const DEFAULT_API_BASE_URL = 'https://ilinkai.weixin.qq.com/';
export const PROTOCOL_VERSION = '2.4.6';
export const BOT_TYPE = '3';
const APP_ID = 'bot';
const CLIENT_VERSION = (2 << 16) | (4 << 8) | 6;
const DEFAULT_TIMEOUT_MS = 15_000;
const LONG_POLL_TIMEOUT_MS = 35_000;
const LOGIN_STATUSES = new Set(['wait', 'scaned', 'confirmed', 'expired', 'scaned_but_redirect', 'need_verifycode', 'verify_code_blocked', 'binded_redirect']);

export class WeixinTransportError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'WeixinTransportError';
    this.code = code;
    this.status = options.status;
  }
}

const nonEmpty = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const isWeixinHost = (host) => host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
  || host === 'wechat.com' || host.endsWith('.wechat.com');

export function normalizeBaseUrl(value) {
  let url;
  try { url = new URL(value || DEFAULT_API_BASE_URL); }
  catch { throw new WeixinTransportError('invalid-base-url', 'invalid WeChat base URL'); }
  if (url.protocol !== 'https:' || !isWeixinHost(url.hostname) || (url.port && url.port !== '443')) {
    throw new WeixinTransportError('untrusted-base-url', 'untrusted WeChat base URL');
  }
  url.username = ''; url.password = ''; url.search = ''; url.hash = ''; url.pathname = '/';
  return url.toString();
}

function headers(token, authenticated = true) {
  const base = { 'iLink-App-Id': APP_ID, 'iLink-App-ClientVersion': String(CLIENT_VERSION) };
  if (!authenticated) return base;
  return {
    ...base,
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64'),
    ...(nonEmpty(token) ? { Authorization: 'Bearer ' + token.trim() } : {}),
  };
}

function baseInfo() {
  return { channel_version: PROTOCOL_VERSION, bot_agent: 'DeepSeekHarness/1.1.0' };
}

export function rejectedProviderResponse(response, keys = ['ret', 'errcode']) {
  if (!response || typeof response !== 'object') return undefined;
  for (const key of keys) {
    const raw = response[key];
    if (raw === undefined || raw === null || raw === 0 || raw === '0') continue;
    const text = String(raw).trim();
    if (/^-?[A-Za-z0-9_.:-]{1,160}$/u.test(text)) return text;
  }
  return undefined;
}

function qrUrl(value) {
  const text = nonEmpty(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    if (url.protocol === 'https:' && isWeixinHost(url.hostname)) return url.toString();
  } catch { /* invalid */ }
  return undefined;
}

async function requestJson(fetchImpl, { method, baseUrl, endpoint, body, token, timeoutMs = DEFAULT_TIMEOUT_MS, signal, authenticated = true, allowEmptyResponse = false }) {
  const url = new URL(endpoint, normalizeBaseUrl(baseUrl));
  if (!isWeixinHost(url.hostname)) throw new WeixinTransportError('untrusted-endpoint', 'untrusted endpoint');
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) throw signal.reason;
  signal?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method,
      headers: headers(token, authenticated),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    if (!response.ok) throw new WeixinTransportError('http-error', 'WeChat HTTP ' + response.status, { status: response.status });
    if (allowEmptyResponse && typeof response.text === 'function') {
      const text = await response.text();
      return text.trim() ? JSON.parse(text) : {};
    }
    return await response.json();
  } catch (error) {
    if (error instanceof WeixinTransportError) throw error;
    if (signal?.aborted) throw signal.reason;
    if (timedOut) throw new WeixinTransportError('timeout', 'WeChat request timed out', { cause: error });
    throw new WeixinTransportError('network-error', error?.message ?? 'WeChat request failed', { cause: error });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export function extractWeixinText(message) {
  for (const item of message?.item_list ?? []) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string' && item.text_item.text.trim()) return item.text_item.text.trim();
    if (item?.type === 3 && typeof item.voice_item?.text === 'string' && item.voice_item.text.trim()) return item.voice_item.text.trim();
  }
  return null;
}

/**
 * Derive the stable bot identity from an iLink account id.
 * The digest pins botId/tokenRef to the account so re-scanning the same account
 * reuses the same credential slot instead of creating a duplicate.
 */
export function deriveWeixinBotIdentity(accountId) {
  const raw = nonEmpty(accountId);
  if (!raw) throw new TypeError('accountId is required');
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return { botId: 'wx_' + digest, tokenRef: 'DSH_WEIXIN_BOT_TOKEN_' + digest.toUpperCase() };
}

/**
 * Turn a confirmed login response into a persistable account record.
 * A confirmed scan is the only event that carries the bot token, so this is the
 * single place that can provision an account without any external plugin.
 */
export function accountFromConfirmed(response, baseUrl) {
  const token = nonEmpty(response?.bot_token);
  const accountId = nonEmpty(response?.ilink_bot_id);
  const ownerUserId = nonEmpty(response?.ilink_user_id);
  if (!token || !accountId || !ownerUserId) {
    throw new WeixinTransportError('incomplete-login', 'WeChat confirmed the scan but returned incomplete account credentials');
  }
  const identity = deriveWeixinBotIdentity(accountId);
  const now = new Date().toISOString();
  return {
    account: {
      botId: identity.botId,
      accountId,
      tokenRef: identity.tokenRef,
      ownerUserId,
      baseUrl: normalizeBaseUrl(nonEmpty(response?.baseurl) ?? baseUrl),
      createdAt: now,
      connectedAt: now,
    },
    token,
  };
}

export function createWeixinTransport({ fetchImpl = fetch, baseUrl = DEFAULT_API_BASE_URL } = {}) {
  const request = (options) => requestJson(fetchImpl, { baseUrl, ...options });
  const rejection = (response, code) => {
    const providerCode = rejectedProviderResponse(response);
    const stale = [response?.ret, response?.errcode].some(value => String(value) === '-14');
    const throttled = [response?.ret, response?.errcode].some(value => String(value) === '-2');
    if (providerCode || stale) throw new WeixinTransportError(
      stale ? 'stale-token' : throttled ? 'rate-limited' : code,
      'WeChat rejected request',
      { status: stale ? '-14' : throttled ? '-2' : providerCode });
  };
  return Object.freeze({
    async beginLogin({ signal, baseUrl: callBaseUrl } = {}) {
      const response = await request({ baseUrl: callBaseUrl, method: 'POST', endpoint: 'ilink/bot/get_bot_qrcode?bot_type=' + encodeURIComponent(BOT_TYPE), body: { local_token_list: [] }, timeoutMs: 10_000, signal });
      rejection(response, 'qr-request-rejected');
      const qrcode = nonEmpty(response?.qrcode);
      if (!qrcode) throw new WeixinTransportError('invalid-qr', 'WeChat returned no QR code');
      return { qrcode, qrcodeUrl: qrUrl(response.qrcode_img_content) };
    },
    async pollLogin({ qrcode, verifyCode, signal, baseUrl: callBaseUrl } = {}) {
      const qr = nonEmpty(qrcode);
      if (!qr) throw new TypeError('qrcode is required');
      let endpoint = 'ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qr);
      if (nonEmpty(verifyCode)) endpoint += '&verify_code=' + encodeURIComponent(verifyCode.trim());
      const value = await request({ baseUrl: callBaseUrl, method: 'GET', endpoint, timeoutMs: LONG_POLL_TIMEOUT_MS, signal, authenticated: false });
      if (!value || typeof value !== 'object' || !LOGIN_STATUSES.has(value.status)) throw new WeixinTransportError('invalid-login-status', 'unknown login status');
      return value;
    },
    async getUpdates({ token, getUpdatesBuf = '', signal, baseUrl: callBaseUrl } = {}) {
      try {
        const response = await request({ baseUrl: callBaseUrl, method: 'POST', endpoint: 'ilink/bot/getupdates', body: { get_updates_buf: getUpdatesBuf, base_info: baseInfo() }, token, timeoutMs: LONG_POLL_TIMEOUT_MS, signal });
        rejection(response, 'updates-rejected');
        return response;
      } catch (error) {
        if (error.code === 'timeout') return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
        throw error;
      }
    },
    async notifyStart({ token, signal, baseUrl: callBaseUrl } = {}) {
      const response = await request({ baseUrl: callBaseUrl, method: 'POST', endpoint: 'ilink/bot/msg/notifystart', token, signal, timeoutMs: 10_000, body: { base_info: baseInfo() } });
      rejection(response, 'start-rejected');
      return response;
    },
    async notifyStop({ token, signal, baseUrl: callBaseUrl } = {}) {
      const response = await request({ baseUrl: callBaseUrl, method: 'POST', endpoint: 'ilink/bot/msg/notifystop', token, signal, timeoutMs: 10_000, body: { base_info: baseInfo() } });
      rejection(response, 'stop-rejected');
      return response;
    },
    async getTypingTicket({ token, toUserId, contextToken, signal, baseUrl: callBaseUrl } = {}) {
      const recipient = nonEmpty(toUserId);
      const context = nonEmpty(contextToken);
      if (!recipient || !context) throw new TypeError('recipient and context token are required for typing');
      const response = await request({
        baseUrl: callBaseUrl, method: 'POST', endpoint: 'ilink/bot/getconfig',
        body: { ilink_user_id: recipient, context_token: context, base_info: baseInfo() },
        token, signal, timeoutMs: 10_000,
      });
      rejection(response, 'typing-config-rejected');
      const ticket = nonEmpty(response?.typing_ticket ?? response?.data?.typing_ticket);
      if (!ticket) throw new WeixinTransportError('typing-ticket-unavailable', 'WeChat did not provide typing ticket');
      return ticket;
    },
    async sendTyping({ token, toUserId, ticket, typing, signal, baseUrl: callBaseUrl } = {}) {
      const recipient = nonEmpty(toUserId);
      const approvedTicket = nonEmpty(ticket);
      if (!recipient || !approvedTicket || typeof typing !== 'boolean')
        throw new TypeError('recipient, ticket and typing boolean are required');
      const response = await request({
        baseUrl: callBaseUrl, method: 'POST', endpoint: 'ilink/bot/sendtyping',
        body: { ilink_user_id: recipient, typing_ticket: approvedTicket,
          status: typing ? 1 : 2, base_info: baseInfo() },
        token, signal, timeoutMs: 10_000, allowEmptyResponse: true,
      });
      rejection(response, 'typing-rejected');
      return { sent: true };
    },
    async sendText({ token, toUserId, text, contextToken, signal, baseUrl: callBaseUrl } = {}) {
      const recipient = nonEmpty(toUserId);
      const content = nonEmpty(text);
      if (!recipient || !content) throw new TypeError('toUserId and text are required');
      const clientId = 'dsh-weixin-' + randomUUID();
      const context = nonEmpty(contextToken);
      const call = (withContext) => request({
        baseUrl: callBaseUrl, method: 'POST', endpoint: 'ilink/bot/sendmessage', token, signal,
        body: { msg: {
          from_user_id: '', to_user_id: recipient, client_id: clientId,
          message_type: 2, message_state: 2,
          item_list: [{ type: 1, text_item: { text: content } }],
          ...(withContext && context ? { context_token: context } : {}),
        }, base_info: baseInfo() },
      });
      const deliver = async (withContext) => {
        for (let attempt = 0; ; attempt += 1) {
          try { return await call(withContext); }
          catch (error) {
            const delay = [400, 1200][attempt];
            if (delay === undefined || error.code !== 'network-error' || signal?.aborted) throw error;
            await new Promise(r => setTimeout(r, delay));
          }
        }
      };
      const response = await deliver(true);
      try {
        rejection(response, 'send-rejected');
      } catch (error) {
        if (error?.code !== 'stale-token' || !context) throw error;
        // iLink expires context_token after a period without inbound messages.
        // Retry once without it as the degraded fallback before giving up.
        try {
          rejection(await deliver(false), 'send-rejected');
          return { sent: true, clientId, degraded: true };
        } catch (retryError) {
          // Keep the stale-token cause even when the tokenless fallback is
          // rejected for another reason, so callers queue the reply for after
          // the next inbound message refreshes the context token.
          throw error;
        }
      }
      return { sent: true, clientId };
    },
  });
}
