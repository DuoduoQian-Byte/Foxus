/* ============================================================================
   公共前端工具（2026-11-10，阶段 2）

   这些函数原先在每个 shared/*.template.html 里各写一份，已经开始漂移。
   统一放在这里，页面用：

       <script src="/js/ui-kit.js"></script>
       <script>
       const { $, esc } = UIK;
       ...
       </script>

   ⚠ 只放"纯函数"与极薄封装：不碰 DOM 结构、不发请求、不依赖任何页面状态。
   ⚠ 新增函数先确认各页实现真的一样，再搬；不一样的留在页面里。
   ============================================================================ */
(function (global) {
  'use strict';

  /** 取元素。 */
  const $ = (id) => document.getElementById(id);

  /** HTML 转义。任何拼进 innerHTML 的外部字符串都必须过它。 */
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const pad2 = n => String(n).padStart(2, '0');
  const ymd = d => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());

  /**
   * 单日日历弹层的**唯一画法**（2026-12-08 从 page-main.js 搬入，判定详情 / 异常记录
   * 原本各抄一份，三处同步维护）。
   *   · 6×7 格，前后月补格标 `.other`；
   *   · `allow` 里没有的日期划掉、不可点（null = 不限）；
   *   · 今天描边、选中填色；翻月按钮到边界置灰。
   * @param o.y / o.m       年、月（1 起）
   * @param o.selected      当前选中的 `YYYY-MM-DD`
   * @param o.allow         可选日期集合（Set）；null = 不限
   * @param o.minMonth / o.maxMonth  翻月边界 `YYYY-MM`（可空）
   * @param o.hint          顶部提示行
   * @param o.dayAttr       日格的 data 属性名（`day` → `data-day`）
   * @param o.actAttr       翻月 / 今天 / 关闭按钮的 data 属性名
   * @param o.noToday       true = 不显示「今天」按钮
   * @param o.foot          底部右侧按钮（默认「关闭」）
   */
  function calPopHtml(o) {
    const y = o.y, m = o.m;
    const allow = o.allow || null;
    const selected = o.selected || '';
    const first = new Date(y, m - 1, 1);
    const dow = (first.getDay() + 6) % 7;
    const start = new Date(y, m - 1, 1 - dow);
    const today = ymd(new Date());
    let cells = '';
    for (let k = 0; k < 42; k++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + k);
      const ds = ymd(d);
      const cls = ['calcell'];
      if (d.getMonth() !== m - 1) cls.push('other');
      if (ds === today) cls.push('today');
      if (ds === selected) cls.push('selected');
      if (allow && !allow.has(ds)) cls.push('disabled');
      cells += '<div class="' + cls.join(' ') + '" data-' + o.dayAttr + '="' + ds + '">'
             + d.getDate() + '</div>';
    }
    const ym = y + '-' + pad2(m);
    const atMin = !!o.minMonth && ym <= o.minMonth;
    const atMax = !!o.maxMonth && ym >= o.maxMonth;
    const a = o.actAttr;
    return '<div class="calhead"><button class="calarrow" data-' + a + '="prev" title="上个月"'
      + (atMin ? ' disabled' : '') + '>‹</button>'
      + '<b class="caltitle">' + y + ' 年 ' + m + ' 月</b>'
      + '<button class="calarrow" data-' + a + '="next" title="下个月"'
      + (atMax ? ' disabled' : '') + '>›</button></div>'
      + (o.hint ? '<div class="calhint">' + esc(o.hint) + '</div>' : '')
      + '<div class="calweek"><span>一</span><span>二</span><span>三</span><span>四</span>'
      + '<span>五</span><span>六</span><span>日</span></div>'
      + '<div class="calgrid">' + cells + '</div>'
      + '<div class="calfoot">'
      + (o.noToday ? '<span></span>' : '<button class="l" data-' + a + '="today">今天</button>')
      + '<div class="r">' + (o.foot || '<button data-' + a + '="close">关闭</button>') + '</div></div>';
  }

  global.UIK = { $, esc, calPopHtml };
})(window);
