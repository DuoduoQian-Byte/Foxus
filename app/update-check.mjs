// ============================================================================
//  更新检查的纯逻辑（不依赖 Electron，可单独测试）
//
//  · 版本号比较与清单校验
//  · 检查时机：每日 12:00、启动补检、唤醒补检、失败 2 小时后重试（当天最多 3 次）
//  · 状态文件 shared/update-state.json 的字段归一
//
//  只检查与提示，不自动下载、不自动安装。失败静默。
// ============================================================================

export const UPDATE_URL = 'https://foxus-lab.netlify.app/update.json';
export const RETRY_MS = 2 * 60 * 60 * 1000;
export const MAX_ATTEMPTS_PER_DAY = 3;
export const FETCH_TIMEOUT_MS = 5000;

export function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 比较版本号：a>b 返回 1，a<b 返回 -1，相等返回 0；非法版本返回 0。 */
export function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function isHttpsUrl(s) {
  if (typeof s !== 'string') return false;
  try { return new URL(s).protocol === 'https:'; } catch { return false; }
}

/** 校验官网 update.json；任何字段不合法即整份判为无效。 */
export function validateManifest(obj) {
  if (!obj || typeof obj !== 'object') return { ok: false };
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (!parseVersion(version)) return { ok: false };
  const date = typeof obj.date === 'string' ? obj.date.trim() : '';
  const download = typeof obj.download === 'string' ? obj.download.trim() : '';
  const notes = typeof obj.notes === 'string' ? obj.notes.trim() : '';
  if (!isHttpsUrl(download)) return { ok: false };
  if (notes && !isHttpsUrl(notes)) return { ok: false };
  return { ok: true, version, date, download, notes };
}

/** 本地日期字符串 YYYY-MM-DD（不能用 toISOString，否则晚间会差一天）。 */
export function dateStr(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

export function emptyState() {
  return { lastSuccessAt: 0, lastAttemptAt: 0, lastAttemptDate: '', attemptsToday: 0, lastPromptedVersion: '', lastManifest: null };
}

function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const m = validateManifest(raw);
  if (!m.ok) return null;
  return { version: m.version, date: m.date, download: m.download, notes: m.notes };
}

export function normalizeState(raw) {
  const s = emptyState();
  if (!raw || typeof raw !== 'object') return s;
  if (Number.isFinite(raw.lastSuccessAt)) s.lastSuccessAt = raw.lastSuccessAt;
  if (Number.isFinite(raw.lastAttemptAt)) s.lastAttemptAt = raw.lastAttemptAt;
  if (typeof raw.lastAttemptDate === 'string') s.lastAttemptDate = raw.lastAttemptDate;
  if (Number.isFinite(raw.attemptsToday)) s.attemptsToday = Math.max(0, Math.floor(raw.attemptsToday));
  if (typeof raw.lastPromptedVersion === 'string') s.lastPromptedVersion = raw.lastPromptedVersion;
  s.lastManifest = normalizeManifest(raw.lastManifest);
  return s;
}

/** 最近一次已经过去的本地 12:00 的时间戳。 */
export function lastNoon(now) {
  const d = new Date(now);
  const noon = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0, 0).getTime();
  return now >= noon ? noon : noon - 24 * 60 * 60 * 1000;
}

/** 下一次本地 12:00 的时间戳（严格晚于 now）。 */
export function nextNoon(now) {
  const d = new Date(now);
  const noon = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0, 0).getTime();
  return now < noon ? noon : new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 12, 0, 0, 0).getTime();
}

/** 自动检查此刻是否应当执行（启动、唤醒与定时器触发时调用）。 */
export function autoDue(state, now) {
  if (state.lastSuccessAt >= lastNoon(now)) return false;   // 本轮已成功
  const today = dateStr(now);
  if (state.lastAttemptDate === today) {
    if (state.attemptsToday >= MAX_ATTEMPTS_PER_DAY) return false;   // 当天次数用尽
    if (state.lastAttemptAt && now < state.lastAttemptAt + RETRY_MS) return false;  // 未到重试时刻
  }
  return true;
}

/** 距离下一次自动检查的毫秒数（不小于 1000）。 */
export function msUntilNext(state, now) {
  const today = dateStr(now);
  if (state.lastAttemptDate === today && state.attemptsToday > 0
      && state.attemptsToday < MAX_ATTEMPTS_PER_DAY
      && state.lastAttemptAt > state.lastSuccessAt
      && state.lastAttemptAt + RETRY_MS > now) {
    return Math.max(1000, state.lastAttemptAt + RETRY_MS - now);
  }
  return Math.max(1000, nextNoon(now) - now);
}

/** 记录一次自动检查尝试（手动检查不调用此函数）。 */
export function recordAttempt(state, now, ok) {
  const today = dateStr(now);
  state.attemptsToday = state.lastAttemptDate === today ? state.attemptsToday + 1 : 1;
  state.lastAttemptDate = today;
  state.lastAttemptAt = now;
  if (ok) state.lastSuccessAt = now;
  return state;
}

/**
 * 拉取并校验官网清单。失败返回 { ok: false }，不抛异常。
 * fetchImpl 可注入（测试用）。
 */
export async function fetchManifest(fetchImpl = fetch, url = UPDATE_URL) {
  if (!isHttpsUrl(url)) return { ok: false };
  try {
    const res = await fetchImpl(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res || !res.ok) return { ok: false };
    const data = await res.json();
    const m = validateManifest(data);
    return m.ok ? { ok: true, manifest: m } : { ok: false };
  } catch {
    return { ok: false };
  }
}
