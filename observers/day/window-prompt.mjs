// V1 的窗口级命名提示词与解析（生产版，移植自 dev/task-level-prompt.mjs）。
//
// 与 dev 版本同源，修改提示词须同步 dev/prompts/ 下的存档。
// 本文件不处理 kind 继承：继承由调用方经 inheritOf 计算，
// 模型仅生成名称与初始类别，继承值优先。

export const SYSTEM = `你在给一个人电脑上的窗口活动起名，并判断活动类别。每行是一个 进程 + 窗口标题 在当天累计的时长。
命名结果会直接成为时间线上任务名，是后续整段活动命名的依据，必须具体到"在做什么"

规则：
1.task 写「动作 + 具体对象」，显示宽度 8~24 格（汉字 2 格，字母/数字/标点 1 格），约 4~12 个汉字，一定要简洁准确有信息量。
例：调试工具站降频规则、设计AI调用记录表格、整理项目排期、编辑临时回复内容。
2.对象必须来自窗口标题或当天已有任务，不许编造。只用程序名、操作方式或空泛对象不合格：
操作命令行终端 / 浏览网页 / 整理项目文件。
3.标题已经写明任务时按标题命名，不要换成程序名；标题只到文件名或文章名时，用「编辑/查看 + 该名称」。
4.标题确实看不出内容时，才可以用「动作 + 程序」兜底，但这是最后的选择，会降低这一行的信息量。
5.复用当天已有任务名要有内容证据，不能只因为用了同一个程序；已有泛名不得吸收标题里写明的新任务。
6.kind 四选一：work 办公/学习/开发/查资料；neutral 即时沟通或纯等待；fun 明确娱乐；unknown 看不出。
公众号推文、资讯页默认 work，是否分心由后续判定决定。
7.checking 必须在 task 输出前完成宽度自检：分别统计汉字、字母、数字、符号、空格数量，并列出计算式（汉字×2 + 其他字符×1），写明总格数，如「汉字8×2+字母2×1=18格」。标点、空格均按1格计算。若超出8~24格，先缩短 task，再重新统计和计算，直到达标。
8.evidence 一句话说明依据，≤40 字，不得声称看到输入里没有的命令或正文。
9.每行都要有结果，i 从 1 起。本地会按第 1~2 条复核，不合格的名字不会采用。
只输出合法 JSON：
{"items":[{"i":1,"task":"…","checking":"汉字8×2+字母2×1=18格，通过","kind":"work","evidence":"…"}]}`;

/**
 * 提示词指纹：修改 SYSTEM 时版本随之变化。
 * 版本不再使窗口名缓存失效（getWindowEntry 不按版本拒绝），
 * 仅写入条目的 v 字段供追溯；修改提示词只影响之后新命名的窗口。
 * 如需强制刷新当日名称，删除 observers/day/window-names/<当日>.json。
 */
export const NAME_VERSION = (() => {
  let h = 2166136261;
  for (const c of SYSTEM) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
})();

const hm = t => new Date(t).toTimeString().slice(0, 5);

/**
 * 构造用户消息。
 * @param {Array<{i:number,startTs:number,endTs:number,sec:number,segs:number,app:string,title:string}>} windows
 * @param {string[]} known 当天或近期已使用的任务名，可归入时复用
 */
export function buildMessages(windows, known = []) {
  const lines = [];
  lines.push('当天已有任务（能归入就复用原名）：');
  lines.push(known.length ? known.map(x => '- ' + x).join('\n') : '（还没有）');
  lines.push('');
  lines.push('窗口（首次–末次时间，段数，当天累计）：');
  for (const e of windows) {
    lines.push(`${e.i}. ${hm(e.startTs)}–${hm(e.endTs)}　共 ${e.segs || 1} 段、合计 ${Math.round(e.sec / 60)} 分钟　${e.app}｜${String(e.title || '').slice(0, 50)}`);
  }
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: lines.join('\n') },
  ];
}

/**
 * 解析模型返回的结果。
 * @returns {Map<number, {task:string, kind:string, checking:string, evidence:string}>|null}
 */
export function parseItems(text) {
  const s = String(text || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let obj;
  try { obj = JSON.parse(s.slice(a, b + 1)); } catch { return null; }
  const list = Array.isArray(obj) ? obj : Array.isArray(obj.items) ? obj.items : null;
  if (!list) return null;
  const out = new Map();
  for (const it of list) {
    const i = Number(it && it.i);
    if (!Number.isInteger(i)) continue;
    const task = String((it && it.task) || '').trim().slice(0, 48);
    if (!task) continue;
    const rawKind = String((it && it.kind) || '').trim();
    // V1 不产生 unknown：无法判断的类别统一记为 neutral，原值保存在 kindFrom 供查。
    // 仅在解析层处理，不修改 SYSTEM 提示词，避免 NAME_VERSION 变化。
    const kindOk = ['work', 'neutral', 'fun'].includes(rawKind);
    const kind = kindOk ? rawKind : 'neutral';
    // 内部对象统一使用 name（与 V2 同名）；模型协议字段仍为 task，仅在此处转换。
    out.set(i, {
      name: task, kind,
      ...(kindOk ? {} : { kindFrom: rawKind || 'missing' }),
      evidence: String(it.evidence || '').slice(0, 80),
      checking: String(it.checking || '').slice(0, 60),
    });
  }
  return out.size ? out : null;
}
