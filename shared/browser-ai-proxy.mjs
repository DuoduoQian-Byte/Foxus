// ============================================================================
//  网页判定的模型代理：运行在服务进程的 worker 线程中。
//
//  浏览器扩展若直接调用模型，需持有明文密钥，而服务端仅向扩展下发脱敏值。
//  将调用移至本代理后，扩展无需存储密钥，新浏览器安装后即可使用；
//  代理运行于独立 worker 线程（独立事件循环），主线程的切块与快照等同步计算
//  不会阻塞该链路，判定耗时与扩展直连供应商基本一致。
//
//  接口：
//    POST /chat  { body: <OpenAI 兼容请求体>, timeoutMs?: number }
//      · body 原样转发至 browser-settings.json 配置的 aiBaseUrl + /chat/completions
//      · model 一律使用服务端配置值（扩展侧配置仅用于显示，避免不一致）
//      · timeoutMs 由调用方声明（扩展当前为 20 秒）；上游计时器为声明值加 5 秒缓冲，
//        上限 60 秒。扩展先超时、代理后清理，代理不会提前中断请求。
//      · 请求体上限 1 MB（实测网页判定最大约 13 KB）。
//    GET /health → { ok: true }
//
//  密钥仅从本机设置文件读取，不写入日志，不回传调用方。
//  仅监听 127.0.0.1；不提供其他路径，不接受调用方指定上游地址。
//
//  用量记账（2026-12-24 起）：代理是网页调用的服务端唯一记账点。
//  上游返回后按响应 usage、实际型号、请求开始时刻写入 usage.json
//  （含高峰量与按型号分桶），扩展侧不再上报 token 与型号；
//  调用方断开或迟到时上游已产生的费用同样记录。
// ============================================================================

import http from 'node:http';
import fs from 'node:fs';
import { dataPath } from './paths.mjs';
import { recordUsage } from './settings.mjs';

const SETTINGS_FILE = dataPath('shared/browser-settings.json');
const PORT = 8091;
const MAX_BODY = 1024 * 1024;          // 请求体上限 1 MB
const MAX_TIMEOUT = 60000;             // 超时上限 60 秒
const DEFAULT_TIMEOUT = 20000;         // 扩展未声明时使用默认值
const BUFFER_MS = 5000;                // 比调用方多保留 5 秒用于清理

/* ── 配置：按文件修改时间缓存 2 秒 ─────────────────────────────────────
 * 主界面更换密钥时写入该文件，代理最多 2 秒后使用新值，无需重启。 */
let cfgCache = { at: 0, mtime: 0, cfg: null };
function readConfig() {
  const now = Date.now();
  if (cfgCache.cfg && now - cfgCache.at < 2000) return cfgCache.cfg;
  try {
    const st = fs.statSync(SETTINGS_FILE);
    if (cfgCache.cfg && st.mtimeMs === cfgCache.mtime) {
      cfgCache.at = now;
      return cfgCache.cfg;
    }
    const o = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    const s = o.settings || {};
    cfgCache = {
      at: now,
      mtime: st.mtimeMs,
      cfg: {
        baseUrl: String(s.aiBaseUrl || '').replace(/\/+$/, ''),
        model: String(s.aiModel || ''),
        key: String(s.aiKey || ''),
      },
    };
    return cfgCache.cfg;
  } catch {
    return cfgCache.cfg || { baseUrl: '', model: '', key: '' };
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return resolve({ tooBig: true });
      try { resolve({ body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
      catch { resolve({ badJson: true }); }
    });
    req.on('error', () => resolve({ badJson: true }));
  });
}

function pickText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (c && c.text) || '').join('');
  return '';
}

/**
 * 按上游响应写入用量账。只记录实际发生的上游请求：
 * 成功判据与扩展一致（HTTP 2xx 且回答非空）；非 2xx 或空回答记失败。
 * kind：网页内容判定为 page，扩展站点性质判定为 site-kind-ext。
 */
function recordUpstream(kind, status, text, cfg, t0) {
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON 按失败记录 */ }
  const u = (j && j.usage) || {};
  const hit = Number(u.prompt_cache_hit_tokens)
    || Number(u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  let ok = status >= 200 && status < 300 && !!j;
  if (ok) {
    const choice = (j.choices && j.choices[0]) || {};
    const msg = choice.message || {};
    const answer = pickText(msg.content);
    const thinking = String(msg.reasoning_content || '');
    if (!answer.trim() && !thinking.trim()) ok = false;
  }
  try {
    recordUsage({
      ok,
      kind,
      promptTokens: Number(u.prompt_tokens) || 0,
      completionTokens: Number(u.completion_tokens) || 0,
      cacheHitTokens: hit,
      modelKey: String(cfg.model || '') + '|' + String(cfg.baseUrl || ''),
      ts: t0,
      browserSrv: true,
    });
  } catch { /* 记账失败不影响转发 */ }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return sendJson(res, 200, { ok: true });

  if (req.method !== 'POST' || req.url !== '/chat') return sendJson(res, 404, { error: '没有这个路径' });

  const parsed = await readBody(req);
  if (parsed.tooBig) return sendJson(res, 413, { error: '请求体超过 1 MB' });
  if (parsed.badJson || !parsed.body || typeof parsed.body !== 'object') {
    return sendJson(res, 400, { error: '请求体不是 JSON' });
  }

  const payload = parsed.body.body;
  if (!payload || typeof payload !== 'object') return sendJson(res, 400, { error: '缺少 body' });

  const cfg = readConfig();
  if (!cfg.baseUrl) return sendJson(res, 503, { error: '还没有配置模型接口地址' });
  if (!cfg.key) return sendJson(res, 503, { error: '还没有填 API 密钥，去 Foxus 主界面 › 设置 › API 密钥里填一下' });

  // 超时协商：调用方声明，代理增加 5 秒缓冲，上限 60 秒。
  const want = Number(parsed.body.timeoutMs);
  const callerMs = Number.isFinite(want) ? Math.min(Math.max(want, 1000), MAX_TIMEOUT) : DEFAULT_TIMEOUT;
  const upstreamMs = Math.min(callerMs + BUFFER_MS, MAX_TIMEOUT);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), upstreamMs);
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      ctl.abort();               // 调用方已断开，终止上游请求
    }
  });

  // model 一律使用服务端配置：扩展侧配置仅用于显示，不决定实际调用的模型。
  const outBody = { ...payload, model: cfg.model || payload.model };

  // 记账档位由调用方声明：页面判定为 page，站点性质判定为 site-kind-ext
  //（与服务端白名单审核的 site-kind-srv 分开）。
  const callerKind = String(parsed.body.kind || '');
  const usageKind = callerKind === 'site-kind' ? 'site-kind-ext' : 'page';
  const t0 = Date.now();

  try {
    const up = await fetch(cfg.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.key,
      },
      body: JSON.stringify(outBody),
      signal: ctl.signal,
    });
    const text = await up.text();
    // 上游已回应即产生费用：先记账，再做调用方断开检查。
    recordUpstream(usageKind, up.status, text, cfg, t0);
    if (clientGone) return;
    let isJson = false;
    try { JSON.parse(text); isJson = true; } catch { /* 按原文返回 */ }
    res.writeHead(up.status, {
      'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(text);
  } catch (e) {
    if (clientGone) return;
    if (e && e.name === 'AbortError') {
      return sendJson(res, 504, { error: `等超过 ${Math.round(upstreamMs / 1000)} 秒没回应` });
    }
    return sendJson(res, 502, { error: '请求发不出去：' + String((e && e.message) || e) });
  } finally {
    clearTimeout(timer);
  }
});

server.on('error', (e) => {
  console.log('  ⚠ 网页模型代理无法监听 127.0.0.1:' + PORT + '：' + ((e && e.message) || e));
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('  网页模型代理    http://127.0.0.1:' + PORT + '/chat（worker 线程）');
});
