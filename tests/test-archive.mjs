// 归档口径的纯函数测试（不碰磁盘、不删任何文件）。
// 用法：node dev/test-archive.mjs
import { retentionDays, cutoffDay, RETENTION_DEFAULT }
  from '../shared/archive.mjs';

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  if (!ok) console.log('      得到 ' + JSON.stringify(got) + '，期望 ' + JSON.stringify(want));
};

console.log('\n【一】保留期收敛（天）');
check('默认 15 天', RETENTION_DEFAULT, 15);
check('空值回退默认 15', retentionDays(''), RETENTION_DEFAULT);
check('非数字回退默认 15', retentionDays('abc'), RETENTION_DEFAULT);
check('7 / 15 / 30 原样保留', [7, 15, 30].map(retentionDays), [7, 15, 30]);
check('低于下限夹到 7', retentionDays(0), 7);
check('高于上限夹到 730', retentionDays(999), 730);
check('小数四舍五入', retentionDays(14.6), 15);

console.log('\n【二】截止日（按天）');
const T = Date.parse('2026-10-19T12:00:00+08:00');
check('截止日格式是本地 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(cutoffDay(15, T)), true);
check('15 天前', cutoffDay(15, T), '2026-10-04');
check('7 天前', cutoffDay(7, T), '2026-10-12');
check('低于下限按 7 天算', cutoffDay(1, T), '2026-10-12');

console.log('\n' + (fail === 0 ? '全部通过（' + pass + ' 项）' : fail + ' 项没过'));
process.exit(fail ? 1 : 0);
