// ============================================================================
//  模型调用（全项目唯一实现）
//
//  独立成文件的原因：思考参数降级、超时、错误上报与用量记账涉及较多接口差异
//  （部分接口不接受 thinking 参数并返回 400，部分接口不支持 response_format，
//  部分模型仅返回思考过程）。这些处理集中在下方 variants 的四级降级中。
//  多个调用方若各自复制实现，错误处理会逐渐不一致。
//
//  本模块不涉及业务逻辑：不处理提示词、缓存与回答类型，
//  仅负责发送 messages、返回文字并记录用量。
// ============================================================================

import fs from 'node:fs';

import { recordUsage } from './settings.mjs';
// 异常流水：调用最终未获得可用回答时，将提示词与模型原话一并落盘。
// 记录点位于 callModel 这一唯一出口，可覆盖全部网络层失败。
// 解析失败不在本模块可见（解析由调用方执行），由调用方另行记录，
// 见 window-judge / day/ai / page-appeal 中的对应位置。
import { recordError, slimMessages } from './error-log.mjs';
// AI 总账：每次调用均记录完整往来（提示词与模型原话）。
// 记录点同样位于唯一出口，判定详情查询依赖该账本，见 shared/ai-call-log.mjs。
import { recordAiCall, recordAiVerdict, newCid } from './ai-call-log.mjs';

/**
 * 内容指纹使用的小哈希（32 位 FNV-1a）。
 * 缓存键包含所有影响结论的输入，由该函数压缩为短串；
 * 提示词或规则变更后哈希随之变化，无需依赖版本号同步。
 */
export function shortHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export function pickText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (c && c.text) || '').join('');
  return '';
}

export function extractJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/* ── 图片（读图模型使用）─────────────────────────────────────────
 *
 * 这是唯一会将屏幕内容原样发送的入口。两道前置校验均在调用方：
 *   ① 「禁止截图的程序」名单（captureDeny），这些程序不抓屏，因此没有图片；
 *   ② 内容取证总开关，关闭时整个抓屏链路不执行。
 *   本模块仅负责编码，不判断是否应发送。
 *
 * 是否可用取决于模型：纯文本模型收到 image_url 会直接返回 400。
 * 读图使用独立配置（mlModel），地址留空表示未启用该档。
 */

/** 将本地图片编码为 data URI（OpenAI 多模态格式要求）。 */
export function imageDataUri(file) {
  const buf = fs.readFileSync(file);
  const mime = /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png';
  return 'data:' + mime + ';base64,' + buf.toString('base64');
}

/** 多模态消息内容：一段文字与一张图片。 */
export function visionContent(text, dataUri) {
  return [
    { type: 'text', text: String(text || '') },
    { type: 'image_url', image_url: { url: dataUri } },
  ];
}

/* ── 模型读图能力检测 ────────────────────────────────────────────
 *
 * 该检测的必要性：模型不支持图片时不会返回错误，
 * 仍返回 200 与「无法查看或识别图片」等说明，调用方会误认为图片无法识别，
 * 实际原因为该档位配置了不支持图片的模型，费用照常产生且结论无效。
 *
 * 判据为接口声明的 input_modalities（DeepSeek 的 /models 接口包含该字段，
 * 实测 deepseek-flash 为 ["text","image"]，deepseek-v4-pro 为 ["text"]）。
 *
 * @returns true 可读图 / false 明确不可读图 / null 无法判断（缺少字段或请求失败）
 *          null 视为未知，不阻止调用，其他厂商可能不提供该字段。
 */
const MODEL_CAPS = new Map();          // "<地址>|<模型>" → { at, can }
const CAPS_TTL = 10 * 60 * 1000;       // 缓存十分钟：够省掉重复请求，又不会把改过的配置锁死

export async function modelCanSeeImages(conf) {
  const base = String((conf && conf.aiBaseUrl) || '').replace(/\/+$/, '');
  const model = String((conf && conf.aiModel) || '');
  if (!base || !model || !conf.aiKey) return null;
  // 密钥包含非 Latin-1 字符时无法发送（原因见 callModelRaw 的同类检查），
  // 此处按无法判断处理，不影响调用方继续执行。
  if (!/^[\x00-\xFF]*$/.test(String(conf.aiKey))) return null;
  const k = base + '|' + model;
  const hit = MODEL_CAPS.get(k);
  if (hit && Date.now() - hit.at < CAPS_TTL) return hit.can;

  let can = null;
  try {
    const r = await fetch(base + '/models', {
      headers: { Authorization: 'Bearer ' + conf.aiKey },
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const j = await r.json();
      const one = (j.data || []).find(m => m && m.id === model);
      const mods = one && one.input_modalities;
      if (Array.isArray(mods)) can = mods.includes('image');
    }
  } catch { /* 无法判断时按未知处理 */ }
  MODEL_CAPS.set(k, { at: Date.now(), can });
  return can;
}

/**
 * 调用一次模型。
 *
 * @param s         设置对象（需包含 aiBaseUrl / aiModel / aiKey）
 * @param messages  OpenAI 格式的 [{role, content}]
 * @param maxTokens 输出上限
 * @returns {{ text, thinking, finishReason, msgKeys, error, fail }}，出错时 text 为空、error 包含原因
 *
 * 出错时不抛出异常，统一通过 error 返回，调用方无需重复编写 try/catch。
 * fail 为异常流水使用的失败类型（'net' / 'http' / 'empty'），不作为判据，
 * 调用方统一判断 error 是否有内容。
 */
/* ── 最近几次模型调用（仅用于排查）─────────────────────
 *
 * 用途：申诉被驳回时用户仅能看到简要结论，无法查看提示词与模型原话。
 *
 * 三条约束：
 *   ① 仅存内存，重启后清空。提示词包含窗口标题、页面标题与目标描述，
 *      落盘会增加隐私面，而该缓冲仅用于即时查看。
 *      异常流水会将失败调用的提示词落盘，属于单独确定的取舍；
 *      本缓冲仍按内存处理。
 *   ② 截图不进入缓冲：图片为 base64 data URL，单次可达数 MB，
 *      且属于最敏感内容。图片位置仅保留一行占位说明。
 *   ③ 每条文字截断至 4000 字（判定提示词包含数十行窗口列表与 OCR 文字）。
 *
 * 可见范围：可打开 http://127.0.0.1:8080/ 的用户。该服务仅本机访问，
 * 但同一台机器上的其他用户可查看最近 20 次的提示词与回答。
 */
const AI_CALLS = [];
const AI_CALLS_MAX = 20;
const AI_CALL_TEXT_MAX = 4000;

// 消息压缩函数位于 error-log.mjs（slimMessages），仅保留一份：
// 异常流水、申诉流水、AI 总账与内存缓冲必须使用同一口径。
// 函数名使用 remember 前缀以区分 AI 总账的 recordAiCall：本函数仅存内存（界面查看最近 20 次），
// recordAiCall 负责落盘（用于复盘），两者不可合并。
function rememberAiCall(rec) {
  AI_CALLS.unshift({
    at: rec.at,
    ms: rec.ms,
    kind: rec.kind,
    model: String(rec.model || ''),
    messages: slimMessages(rec.messages).map(m => ({
      role: m.role,
      text: String(m.text || '').slice(0, AI_CALL_TEXT_MAX),
    })),
    reply: String((rec.result && rec.result.text) || ''),
    error: String((rec.result && rec.result.error) || ''),
  });
  if (AI_CALLS.length > AI_CALLS_MAX) AI_CALLS.length = AI_CALLS_MAX;
}

/** 最近几次模型调用，按时间倒序，供界面「查看最近几次模型调用」使用。 */
export function recentAiCalls() {
  return AI_CALLS.map(x => ({ ...x, messages: x.messages.map(m => ({ ...m })) }));
}

/**
 * 迟到回答（等待时间超过超时线两倍）仍可使用的用途。
 *
 * 模型已返回回答时费用与限额均已消耗，结果应被使用，
 * 但仅限对时间不敏感的用途：站点性质、工具站、Day 命名与申诉，
 * 这些判定对象不会因延迟数分钟而变化。
 * 实时画面（窗口类别、标题、内容、网页判定、抽样读图）仍按失败降级：
 * 结论描述的是数分钟前的画面，用于拦截或放行的风险高于不使用。
 */
const LATE_ANSWER_OK = new Set([
  'site-kind', 'tool-site', 'appeal', 'apx-img',
  'window-name', 'block-name', 'v1-rerun', 'v2-rerun',
]);

/**
 * 调用一次模型。
 *
 * @param ctx 可选。{ target: {app, cls, title, key, host, url, n, src}, grabMs }，
 *            表示本次判定的对象，写入 AI 总账（ai-calls/）。省略时仍可执行，
 *            但该行缺少目标信息，复盘时无法定位页面或窗口。
 * @returns 返回值附加 .call = { cid, done(verdict) }：调用点解析出结论后调用
 *          r.call.done({action, cat, d, c, by, basis, basisWhy, r}) 补写一行。
 *          未调用时这些字段为空（见 ai-call-log.mjs 文件头）。
 */
export async function callModel(s, messages, maxTokens, timeoutMs = 60000, kind = 'block', ctx = null) {
  const t0 = Date.now();
  const noUsage = !!(ctx && ctx.noUsage);
  const r = await callModelRaw(s, messages, maxTokens, timeoutMs, kind,
    { noUsage, usageKind: (ctx && ctx.usageKind) || '' });
  const ms = Date.now() - t0;
  // 事后超时检查。callModelRaw 中的 setTimeout(controller.abort) 依赖事件循环及时执行：
  // 主线程被长任务占用时会被推迟，超时保护失效，且调用仍可能记为成功。
  // 等待时间超过超时线一倍时，回答对应的是数分钟前的画面，不适用于实时判定。
  // 按用途区分：仅实时画面判定失败；时间不敏感的用途（见 LATE_ANSWER_OK）
  // 照常使用并写入缓存，费用已产生且判定对象未变化。
  // 该判断位于记账之前，确保超时仍记录在账。
  if (ms > timeoutMs * 2 && !LATE_ANSWER_OK.has(kind)) {
    r.error = `等超过 ${timeoutMs / 1000} 秒没回应（实际等了 ${Math.round(ms / 1000)} 秒）`;
    r.fail = 'timeout';
  }
  rememberAiCall({ at: t0, ms, kind, model: s.aiModel, messages, result: r });
  // AI 总账：每次调用记录完整往来；结论部分由调用点通过 r.call.done 补写。
  // ctx.noLedger 为真时不写入该账本（用于开发工具干跑）：
  // 该账本用于回答「当时为什么如此判定」，混入演示调用后会在判定详情中产生
  // 缺少 app 与 host 的行。用量账照常记录，仅不进入复盘账。
  const noLedger = !!(ctx && ctx.noLedger);
  try {
    const cid = noLedger ? '' : newCid();
    if (!noLedger) {
      recordAiCall({ cid, ts: t0, kind, model: s.aiModel, ms, msgs: messages, result: r,
                     target: ctx && ctx.target,
                     grabMs: ctx && ctx.grabMs, innerMs: ctx && ctx.innerMs,
                     uiaMs: ctx && ctx.uiaMs, shotMs: ctx && ctx.shotMs, ocrMs: ctx && ctx.ocrMs });
    }
    r.call = {
      cid,
      // 补写行的 ts 必须沿用调用时刻，不使用当前时间：
      // 跨午夜时两行会写入不同日期的文件，读取时无法关联，该次调用不会在界面显示。
      done: (v) => {
        if (noLedger) return;
        try { recordAiVerdict(cid, { ...(v || {}), ts: t0 }); } catch { /* 记账失败不影响主流程 */ }
      },
    };
  } catch { /* 记账失败不影响调用本身 */ }
  // 异常流水：调用最终未获得可用回答时，记录提示词与模型原话。
  // 两种情况均记录：① 网络层错误；② 接口返回 200 但模型未返回文字与思维链。
  try {
    if (!noUsage && r.error) {
      recordError(kind, r.fail || 'http', messages, r, { model: s.aiModel, ms });
    } else if (!noUsage && !String(r.text || '').trim() && !String(r.thinking || '').trim()) {
      recordError(kind, 'empty', messages, r, {
        model: s.aiModel, ms,
        err: '接口回了 200，但模型一个字都没答（finish_reason=' + (r.finishReason || '未知')
           + '；message 里只有：' + ((r.msgKeys || []).join('、') || '空的') + '）',
      });
    }
  } catch { /* 记账失败不影响调用本身 */ }
  return r;
}

/**
 * 去除字符串中的孤立代理项。
 *
 * 截断网页摘要或窗口标题时可能切在 emoji 中间，留下半个代理项。
 * JSON.stringify 会将其写为 "\�"，符合 JSON 规范，但部分接口解析器会返回 400：
 *   Failed to parse the request body as JSON: messages[1].content:
 *   unexpected end of hex escape at line 1 column 8551
 * 该错误表现为请求体异常，实际原因是内容包含半个字符。
 * 在发送前统一清理，覆盖全部调用点。
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export function wellFormed(text){
  return String(text == null ? '' : text).replace(LONE_SURROGATE, '');
}

async function callModelRaw(s, messages, maxTokens, timeoutMs = 60000, kind = 'block', opts = {}) {
  const noUsage = opts.noUsage === true;
  const usageKind = opts.usageKind || kind;
  // 验证脚本使用假模型干跑时不记录用量与异常，避免测试调用使 V1/V2 次数与当日花费失真。
  // usageKind 指定用量账的档位（默认为 kind）；AI 总账仍按 kind 归档。
  const use = o => { if (!noUsage) recordUsage({ ...o, kind: usageKind }); };
  const url = String(s.aiBaseUrl).replace(/\/+$/, '') + '/chat/completions';
  // HTTP 头的值仅允许 Latin-1（0x00–0xFF）。密钥包含中文或全角字符时，
  // fetch 会抛出 Cannot convert argument to a ByteString，日志中仅有底层错误信息。
  // 此处提前拦截并返回明确原因，不再发起请求。
  if (!/^[\x00-\xFF]*$/.test(String(s.aiKey == null ? '' : s.aiKey))) {
    const why = '密钥含中文或全角字符，无法用于请求头。请在设置中修改后重试。';
    use({ kind, ok: false, note: why });
    return { text: '', thinking: '', fail: 'net', error: why };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const baseBody = {
    model: s.aiModel,
    // 见 wellFormed 的说明：未清理时，半个 emoji 即可导致请求返回 400
    messages: (Array.isArray(messages) ? messages : []).map(m => ({
      ...m,
      content: typeof m.content === 'string' ? wellFormed(m.content) : m.content,
    })),
    temperature: 0,
    max_tokens: maxTokens,
    stream: false,
  };

  const doFetch = body => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.aiKey },
    body: JSON.stringify(body),
    signal: controller.signal,
  });

  // 两个可选参数的接口兼容性不同，按功能从多到少的顺序依次尝试。
  // 仅在返回 400 且错误信息涉及这两个参数时降级；其他错误（密钥无效、限流）如实上报。
  const variants = [
    { ...baseBody, thinking: { type: 'disabled' }, response_format: { type: 'json_object' } },
    { ...baseBody, thinking: { type: 'disabled' } },
    { ...baseBody, response_format: { type: 'json_object' } },
    baseBody,
  ];

  let res;
  try {
    for (let i = 0; i < variants.length; i++) {
      res = await doFetch(variants[i]);
      if (res.status !== 400) break;
      const detail = await res.text().catch(() => '');
      const aboutOptional = /thinking|response_format|json_object/i.test(detail);
      if (!aboutOptional || i === variants.length - 1) {
        clearTimeout(timer);
        use({ kind, ok: false, note: '400 ' + detail.slice(0, 120) });
        return { text: '', thinking: '', fail: 'http', error: `接口返回 400：${detail.slice(0, 300)}` };
      }
    }
  } catch (err) {
    clearTimeout(timer);
    use({ kind, ok: false, note: String(err).slice(0, 120) });
    const why = err && err.name === 'AbortError' ? `等超过 ${timeoutMs / 1000} 秒没回应` : String(err);
    return { text: '', thinking: '', fail: 'net', error: '请求发不出去：' + why };
  }
  clearTimeout(timer);

  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { /* 读取失败时忽略 */ }
    use({ kind, ok: false, note: `${res.status}` });
    return { text: '', thinking: '', fail: 'http', error: `接口返回 ${res.status}：${detail || res.statusText}` };
  }

  let json;
  try {
    json = await res.json();
  } catch {
    // 此情况记为失败：请求虽已发出，但未获得答案，
    // 若记为成功会使复盘页的失败次数仅反映连接失败，遗漏实际异常。
    use({ kind, ok: false, note: '接口返回的不是 JSON' });
    return { text: '', thinking: '', fail: 'http', error: '接口返回的不是 JSON' };
  }

  const u = (json && json.usage) || {};
  // 缓存命中的输入 token 数，用于分档计价。
  // 各接口字段不同：DeepSeek 使用 prompt_cache_hit_tokens，
  // OpenAI 兼容接口使用 prompt_tokens_details.cached_tokens。
  // 均缺失时按 0 处理，视为全部未命中。
  const cacheHitTokens = Number(u.prompt_cache_hit_tokens)
    || Number((u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens))
    || 0;
  const choice = (json && json.choices && json.choices[0]) || {};
  const msg = choice.message || {};
  const text = pickText(msg.content);
  const thinking = String(msg.reasoning_content || '');
  // 接口返回 200 但模型未返回内容时，用量账记为失败，
  // 使 calls 反映实际获得回答的次数；token 照常记录。
  // 异常流水不在此处写入：callModel 的 empty 分支包含 finish_reason 与 msgKeys，
  // 信息更完整，避免重复记录。
  const emptyAnswer = !text.trim() && !thinking.trim();
  use({ kind,
    ok: !emptyAnswer,
    note: emptyAnswer ? 'empty' : '',
    promptTokens: Number(u.prompt_tokens) || 0,
    completionTokens: Number(u.completion_tokens) || 0,
    cacheHitTokens,
  });

  return {
    text,
    thinking,
    finishReason: choice.finish_reason || '未知',
    msgKeys: Object.keys(msg),      // 模型未返回内容时，用于确认接口实际返回的字段
  };
}
