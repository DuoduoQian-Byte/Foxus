// ============================================================================
//  模型可见正文与内容指纹
//
//  将抓屏文本转换为提示词实际送出的正文，并提供内容指纹。
//  提示词与指纹共用同一份截取逻辑，指纹只覆盖模型实际看到的文字。
//
//  约束：
//    · 正文按行截取：单行最多 CONTENT_LINE_MAX 字，总量最多 CONTENT_CHAR_BUDGET 字。
//    · 指纹比较前归一化：空白合并、零宽字符移除、数字串统一替换。
//  原因：控件树的单行可能包含整段正文，不按行截取会挤掉其余行；
//        页面上的计数与时间会变化，归一化后避免同一内容因数字变化被重复判定。
// ============================================================================

import { createHash } from 'node:crypto';

const CONTENT_CHAR_BUDGET = 1500;
const CONTENT_LINE_MAX = 300;

/** 返回送入模型的正文行，已按字符预算截取。 */
export function modelContentLines(content) {
  const out = [];
  let left = CONTENT_CHAR_BUDGET;
  for (const ln of String(content || '').split('\n')) {
    if (left <= 0) break;
    const s = ln.trim().slice(0, CONTENT_LINE_MAX);
    if (!s) continue;
    out.push(s);
    left -= s.length;
  }
  return out;
}

/** 移除零宽字符。区间 0x200b-0x200f 与 0xfeff 不占显示空间，但会使相同正文的哈希不同。 */
function stripZeroWidth(s) {
  let out = '';
  for (const ch of String(s || '')) {
    const c = ch.codePointAt(0);
    if ((c >= 0x200b && c <= 0x200f) || c === 0xfeff) continue;
    out += ch;
  }
  return out;
}

/** 归一化模型可见正文：合并空白、移除零宽字符、数字串替换为 #。 */
export function normalizeModelText(s) {
  return stripZeroWidth(s)
    .replace(/[\d０-９]+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 返回模型可见正文的指纹。
 * 哈希只依赖最终正文；调用方另需比较提示词指纹与模型名。
 */
export function modelTextFingerprint(text) {
  const norm = normalizeModelText(modelContentLines(text).join('\n'));
  const h = createHash('sha1').update(norm).digest('hex').slice(0, 16);
  return { h, n: norm.length };
}
