// ============================================================================
//  流水记录中的本地可读时间。
//
//  独立成文件的原因：各流水此前仅记录 ts（epoch 毫秒），直接查看文件无法判断时间。
//
//  位于 shared/ 是因为桌面端与网页端账本均需使用，不得在写入端各自实现，
//  避免格式化逻辑分散导致时间不一致。
//
//  该时间为本地时间而非 UTC，用于与本地时钟对照。
//  需要跨时区比较时使用 ts，其始终存在，不应以本字段作为唯一时间来源。
// ============================================================================

const pad2 = n => String(n).padStart(2, '0');

/** epoch 毫秒 → 本地时间字符串（YYYY-MM-DD HH:mm:ss）。 */
export function stamp(ts) {
  const d = new Date(Number(ts) || Date.now());
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
