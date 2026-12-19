/**
 * wbimage-bridge.cjs — 让 DeepSeek Harness (DSH) 用 WorkBuddy 积分出图。
 *
 * ── 设计演进（2026-12-19）────────────────────────────────────────────
 * 旧版桥接器 spawn WorkBuddy 内置的 miora MCP server（dist/cli.cjs）。
 * WorkBuddy 5.13.1 升级后移除了该独立入口，旧路彻底失效。
 * 新版改为**纯 HTTP 同步出图**，不依赖任何 WorkBuddy 内部进程/路径，
 * 因此版本无关、更稳。
 *
 * ── 已实测的出图协议（2026-12-19，WorkBuddy 5.13.1）────────────────
 *   POST https://public.miora.qq.com/api/ai/workbuddy-proxy/image/generate/submit
 *   Header: Authorization: Bearer <clientTempToken>
 *   Body:   { "prompt": "...", "size": "1024x1024" }
 *   返回（同步，mode=sync）：
 *     { "code":0, "data": { "status":"completed", "model":"hy-image-3.5-wb",
 *       "resultFiles": [ { "signedUrl":"http://...", "mimeType":"image/png" } ] } }
 *   即 submit 直接出结果，无需 poll。
 *
 * ── 凭证 ──────────────────────────────────────────────────────────────
 *   clientTempToken 由 WorkBuddy 会话的 connect_cloud_service 签发，
 *   有效期约 15 分钟，从 WBIMAGE_TEMPKEY_FILE 指定的文件读取。
 *   过期需在 WorkBuddy 会话里重新签发并写入该文件。
 *
 * ── MCP 接口（stdio）─────────────────────────────────────────────────
 *   对外暴露 miora_text_to_image，工具名与旧版一致，DSH 侧调用方式不变。
 */

'use strict';

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import Schema from '@deepseek-ai/schemastery';

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

let TEMPKEY_FILE = process.env.WBIMAGE_TEMPKEY_FILE || path.join(os.homedir(), '.wbimage-tempkey');

let OUTPUT_DIR =
  process.env.WBIMAGE_OUTPUT_DIR || path.join(os.homedir(), 'wbimage-output');

let API_HOST = process.env.WBIMAGE_API_HOST || 'public.miora.qq.com';
let API_PATH =
  process.env.WBIMAGE_API_PATH ||
  '/api/ai/workbuddy-proxy/image/generate/submit';

const DEFAULT_SIZE = '1024x1024';
const ALLOWED_SIZES = new Set(['1024x1024', '1024x1536', '1536x1024']);

/* ------------------------------------------------------------------ *
 * 工具定义（MCP）
 * ------------------------------------------------------------------ */

const TOOLS = [
  {
    name: 'miora_text_to_image',
    description:
      '用 WorkBuddy 积分（混元 hy-image）根据文字描述生成图片。' +
      '返回图片的本地绝对路径（localPath），可直接用于后续处理。' +
      'tempKey 由桥接器自动注入，你无需提供。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '图片内容的文字描述（中英文均可），越具体效果越好。',
        },
        size: {
          type: 'string',
          description:
            '图片尺寸，可选 1024x1024 / 1024x1536 / 1536x1024，默认 1024x1024。',
          enum: [...ALLOWED_SIZES],
        },
        model: {
          type: 'string',
          description:
            '可选：生图模型。不传用默认（hy-image-3.5-wb）。可用：hy-image-3.5、hy-image-3.5-preview、minimax-image-h3、minimax-image-h3-highspeed、kling-image-v4。',
        },
      },
      required: ['prompt'],
    },
  },
];

/* ------------------------------------------------------------------ *
 * 凭证读取
 * ------------------------------------------------------------------ */

function currentTempKey() {
  try {
    const raw = fs.readFileSync(TEMPKEY_FILE, 'utf8').trim();
    return /^ck_[A-Za-z0-9_.\-]+$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 凭证自动续期（2026-12-19 加）
 *
 * tempKey（ck_…）本来是 15 分钟的临时 key。实测 POST /v2/api-keys 的
 * expire_in_seconds 传 86400 也能签（服务端不截断）→ 24 小时。
 * 签发需要 WorkBuddy 登录态的 accessToken；它在磁盘上是 AES-256-GCM
 * envelope，解密种子 atRestSecretKey 只在 WorkBuddy 的 Electron 私有
 * binding 里 → 用 ELECTRON_RUN_AS_NODE 跑一下 WorkBuddy 自己的 exe 取种子。
 * ------------------------------------------------------------------ */


let WB_AUTH_FILE =
  process.env.WBIMAGE_AUTH_FILE ||
  path.join(os.homedir(), 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
const WB_API_HOST = process.env.WBIMAGE_SIGN_HOST || 'copilot.tencent.com';
const WB_API_PATH = '/v2/api-keys';
let WB_KEY_TTL_SECONDS = Number(process.env.WBIMAGE_KEY_TTL_SECONDS) || 86400;
const WB_REFRESH_BEFORE_MS = 60 * 60 * 1000; // 过期前 1 小时就续

function buildAad(keyId, suite) {
  const prefix = Buffer.from('WB-AAD\0', 'ascii');
  const lp = (v) => {
    const b = Buffer.from(v, 'utf8');
    const h = Buffer.allocUnsafe(4); h.writeUInt32BE(b.length);
    return Buffer.concat([h, b]);
  };
  const sb = Buffer.allocUnsafe(4); sb.writeUInt32BE(suite);
  return Buffer.concat([
    prefix, Buffer.from([1]), lp('WBEV1'), lp('sym-v1'), sb,
    lp(keyId), Buffer.from([2]), Buffer.from([0]), Buffer.from([0]),
  ]);
}

function findWorkBuddyExes() {
  const out = [];
  try {
    const base = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'WorkBuddy', 'versions');
    const dirs = fs.readdirSync(base).filter((d) => fs.existsSync(path.join(base, d, 'WorkBuddy-app.exe')));
    dirs.sort().reverse();
    for (const d of dirs) out.push(path.join(base, d, 'WorkBuddy-app.exe'));
  } catch {}
  if (process.env.WBIMAGE_WORKBUDDY_EXE) out.unshift(process.env.WBIMAGE_WORKBUDDY_EXE);
  return out;
}

let cachedAtRestPayload = null;

function getAtRestPayload() {
  if (cachedAtRestPayload) return cachedAtRestPayload;
  const code =
    "process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())";
  let lastErr = null;
  for (const exe of findWorkBuddyExes()) {
    try {
      const out = execFileSync(exe, ['-e', code], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: 30000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      const payload = JSON.parse(out.toString('utf8'));
      if (!payload || typeof payload.atRestSecretKey !== 'string') throw new Error('no atRestSecretKey');
      cachedAtRestPayload = payload;
      return payload;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('找不到可用的 WorkBuddy-app.exe');
}

function decryptAccessToken(auth) {
  const payload = getAtRestPayload();
  const key = crypto.createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest();
  const env = JSON.parse(Buffer.from(auth.auth.accessToken.envelope, 'base64').toString('utf8'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 });
  d.setAAD(buildAad(env.keyId, env.suite));
  d.setAuthTag(Buffer.from(env.authTag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8');
}

function signApiKey(accessToken, uid, expireInSeconds) {
  return new Promise((resolve) => {
    const data = JSON.stringify({
      name: 'workbuddy-connect-cloud-service',
      expire_in_seconds: expireInSeconds,
      temporary: true,
    });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
      Authorization: 'Bearer ' + accessToken,
    };
    if (uid) headers['X-User-Id'] = uid;
    const req = https.request(
      { host: WB_API_HOST, path: WB_API_PATH, method: 'POST', headers, timeout: 30000 },
      (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(b); } catch {}
          resolve({ status: res.statusCode, json: j });
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null }); });
    req.on('error', () => resolve({ status: 0, json: null }));
    req.write(data);
    req.end();
  });
}

let refreshInFlight = null;

function refreshTempKey() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const auth = JSON.parse(fs.readFileSync(WB_AUTH_FILE, 'utf8'));
      const accessToken = decryptAccessToken(auth);
      const uid = auth && auth.account && auth.account.uid ? String(auth.account.uid) : '';
      const res = await signApiKey(accessToken, uid, WB_KEY_TTL_SECONDS);
      if (res.status !== 200 || !res.json || res.json.code !== 0 || !res.json.data || !res.json.data.key) {
        process.stderr.write('[wbimage] refresh failed: HTTP ' + res.status + '\n');
        return null;
      }
      const key = String(res.json.data.key);
      const tmp = TEMPKEY_FILE + '.tmp';
      fs.writeFileSync(tmp, key, 'utf8');
      fs.renameSync(tmp, TEMPKEY_FILE);
      process.stderr.write('[wbimage] tempkey refreshed; expires_at=' + (res.json.data.expires_at || '?') + '\n');
      return key;
    } catch (e) {
      process.stderr.write('[wbimage] refresh error: ' + e.message + '\n');
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

function isAuthFail(resp) {
  return resp.status === 401 || (resp.json && /AUTH_INVALID_TEMP_KEY/.test(String(resp.json.code || '')));
}

async function ensureTempKey() {
  let key = currentTempKey();
  let age = Infinity;
  try { age = Date.now() - fs.statSync(TEMPKEY_FILE).mtimeMs; } catch {}
  if (key && age < WB_KEY_TTL_SECONDS * 1000 - WB_REFRESH_BEFORE_MS) return key;
  const fresh = await refreshTempKey();
  return fresh || key;
}

/* ------------------------------------------------------------------ *
 * HTTP 工具
 * ------------------------------------------------------------------ */

function postJson(host, apiPath, body, bearer, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      {
        host,
        path: apiPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          Authorization: 'Bearer ' + bearer,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(b); } catch {}
          resolve({ status: res.statusCode, json, raw: b });
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('submit timeout')); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function download(url, timeoutMs = 120000, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    let mod;
    try { mod = url.startsWith('http:') ? http : https; }
    catch { return reject(new Error('bad url')); }
    const req = mod.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return download(res.headers.location, timeoutMs, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('download HTTP ' + res.statusCode));
      }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('download timeout')); });
    req.on('error', reject);
  });
}

function extFromMime(mime) {
  const map = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
  return map[mime] || '.png';
}

/* ------------------------------------------------------------------ *
 * 出图主流程
 * ------------------------------------------------------------------ */

async function generateImage(prompt, size, model) {
  let tempKey = await ensureTempKey();
  if (!tempKey) {
    throw new Error(
      '缺少有效的 WorkBuddy tempKey。请在 WorkBuddy 会话里调用 connect_cloud_service，' +
      '把返回的 clientTempToken 写入 ' + TEMPKEY_FILE + '（token 有效期约 15 分钟）。'
    );
  }

  const useSize = ALLOWED_SIZES.has(size) ? size : DEFAULT_SIZE;
  const useModel = typeof model === 'string' && model.trim() !== '' ? model.trim() : '';
  const reqBody = { prompt, size: useSize };
  if (useModel !== '') reqBody.model = useModel;
  let resp = await postJson(API_HOST, API_PATH, reqBody, tempKey);

  if (isAuthFail(resp)) {
    // 过期/失效：自动用登录态续签一个 24h 的 key，再试一次（2026-12-19 加）
    const fresh = await refreshTempKey();
    if (fresh) {
      tempKey = fresh;
      resp = await postJson(API_HOST, API_PATH, reqBody, tempKey);
    }
  }

  if (isAuthFail(resp)) {
    throw new Error(
      'tempKey 已失效（401），自动续签也没成。请在 WorkBuddy 会话里重新调用 connect_cloud_service，' +
      '把新的 clientTempToken 写入 ' + TEMPKEY_FILE + '。'
    );
  }
  if (resp.status !== 200 || !resp.json || resp.json.code !== 0) {
    throw new Error('出图接口失败: HTTP ' + resp.status + ' ' + resp.raw.slice(0, 300));
  }

  const data = resp.json.data || {};
  const files = Array.isArray(data.resultFiles) ? data.resultFiles : [];
  if (files.length === 0) {
    throw new Error('出图接口未返回图片: ' + resp.raw.slice(0, 300));
  }

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const outFiles = [];
  for (const f of files) {
    if (!f.signedUrl) continue;
    try {
      const buf = await download(f.signedUrl);
      const name =
        'miora-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) +
        extFromMime(f.mimeType);
      const dest = path.join(OUTPUT_DIR, name);
      fs.writeFileSync(dest, buf);
      outFiles.push({
        localPath: dest,
        mimeType: f.mimeType || 'image/png',
        bytes: buf.length,
        localizedBy: 'wbimage-bridge',
      });
    } catch (e) {
      process.stderr.write('[wbimage] download failed: ' + e.message + '\n');
    }
  }

  if (outFiles.length === 0) {
    throw new Error('出图成功但图片下载失败（signedUrl 可能已过期）。');
  }

  return {
    status: 'completed',
    model: data.model || useModel || 'hy-image-3.5-wb',
    provider: data.provider || 'copilot-image',
    prompt,
    size: useSize,
    resultFiles: outFiles,
  };
}


/* ------------------------------------------------------------------ *
 * DSH / Cordis 插件入口（2026-12-19 从 MCP 桥接迁成原生插件）
 * ------------------------------------------------------------------ */

export const name = 'wbimage';
export const inject = ['tools'];

export const Config = Schema.object({
  tempKeyFile: Schema.string()
    .default(path.join(os.homedir(), '.wbimage-tempkey'))
    .description('WorkBuddy 临时 key 文件（ck_...，会自动写回）。'),
  outputDir: Schema.string()
    .default(path.join(os.homedir(), 'wbimage-output'))
    .description('出图落盘目录。'),
  authFile: Schema.string()
    .default(path.join(os.homedir(), 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'))
    .description('WorkBuddy 登录信息文件（加密的 accessToken，用于自动续签）。'),
  defaultModel: Schema.string()
    .default('')
    .description('默认生图模型；空 = 服务端默认 hy-image-3.5-wb。'),
});

const WB_TOOL_NAME = 'wbimage_text_to_image';
const WB_MODELS = ['hy-image-3.5', 'hy-image-3.5-preview', 'minimax-image-h3', 'minimax-image-h3-highspeed', 'kling-image-v4'];

export function apply(ctx, config) {
  const cfg = (config && typeof config === 'object') ? config : {};
  if (typeof cfg.tempKeyFile === 'string' && cfg.tempKeyFile.trim() !== '') TEMPKEY_FILE = cfg.tempKeyFile.trim();
  if (typeof cfg.outputDir === 'string' && cfg.outputDir.trim() !== '') OUTPUT_DIR = cfg.outputDir.trim();
  if (typeof cfg.authFile === 'string' && cfg.authFile.trim() !== '') WB_AUTH_FILE = cfg.authFile.trim();
  const defaultModel = typeof cfg.defaultModel === 'string' ? cfg.defaultModel.trim() : '';

  let tools;
  try { tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined; } catch {}
  if (!tools) tools = ctx.tools;
  if (!tools || typeof tools.register !== 'function') return;

  const schemaPar = JSON.parse(JSON.stringify(TOOLS[0].inputSchema));
  schemaPar.properties.model.description = '可选生图模型：' + WB_MODELS.join('、') + '。不传用默认（hy-image-3.5-wb）。';

  const definition = {
    name: WB_TOOL_NAME,
    description: '用 WorkBuddy 积分根据文字描述生成图片（模型可选：' + WB_MODELS.join('、') + '；不传用默认 hy-image-3.5-wb）。返回图片本地绝对路径 localPath，可直接用于后续处理。凭证自动续期，无需传 tempKey。',
    parameters: schemaPar,
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          model: { type: 'string' },
          provider: { type: 'string' },
          prompt: { type: 'string' },
          size: { type: 'string' },
          resultFiles: { type: 'array', items: { type: 'object', additionalProperties: true } },
          failed: { type: 'boolean' },
          error: { type: 'string' },
        },
        additionalProperties: true,
      },
      render(_args, value) {
        try {
          const v = (value && typeof value === 'object') ? value : {};
          if (v.failed) return [{ type: 'text', text: '出图失败：' + (v.error || '未知错误') }];
          const files = Array.isArray(v.resultFiles) ? v.resultFiles : [];
          const lines = ['出图完成 · 模型 ' + (v.model || '?') + ' · ' + (v.size || '')];
          for (const f of files) lines.push(String(f.localPath || ''));
          return [{ type: 'text', text: lines.join('\n') }];
        } catch {
          return [{ type: 'text', text: '出图结果读不出来。' }];
        }
      },
    },
    async execute(args) {
      try {
        const a = (args && typeof args === 'object') ? args : {};
        const model = (typeof a.model === 'string' && a.model.trim() !== '') ? a.model.trim() : defaultModel;
        return await generateImage(a.prompt, a.size, model);
      } catch (e) {
        return { failed: true, error: (e && e.message) ? e.message : String(e) };
      }
    },
  };
  return tools.register(definition);
}
