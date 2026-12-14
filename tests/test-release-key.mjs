// ============================================================================
//  定时放行的目标键（2026-12-06）
//
//  跑法（仓库根）：node dev/test-release-key.mjs
//
//  验的是 observers/desktop/identify.mjs 的两个纯函数：
//    · releaseKey —— 定时放行按**进程**记（同进程换标题不换键）；
//    · targetKey  —— 「本次放行」与流水仍按「进程·标题」（换标题就换键）。
//  取的是 2026-12-06 15:06 网易云的实测窗口名。
// ============================================================================

import { releaseKey, targetKey } from '../observers/desktop/identify.mjs';

let fail = 0;
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + '  got=' + JSON.stringify(got));
}

// 进程键：小写、去 .exe
eq('releaseKey 去 .exe 并转小写', releaseKey({ app: 'CloudMusic.exe' }), 'cloudmusic');
eq('releaseKey 与大小写无关', releaseKey({ app: 'Weixin' }), 'weixin');
eq('releaseKey 空输入', releaseKey({}), '');

// 同进程不同窗口 → 同一个放行键，这正是这次要的
eq('同进程不同标题同键',
  releaseKey({ app: 'cloudmusic', title: '网易云音乐' }),
  releaseKey({ app: 'cloudmusic', title: '轨迹 - 周杰伦' }));
eq('同进程空标题同键',
  releaseKey({ app: 'cloudmusic', title: '' }), 'cloudmusic');

// 「本次放行」仍按窗口：换标题就换键
eq('targetKey 按标题区分',
  targetKey({ app: 'cloudmusic', title: '网易云音乐' })
    !== targetKey({ app: 'cloudmusic', title: '轨迹 - 周杰伦' }), true);
eq('targetKey 保留原样进程名',
  targetKey({ app: 'CloudMusic.exe', title: '网易云音乐' }), 'CloudMusic.exe·网易云音乐');

if (fail > 0) { console.log('FAILED: ' + fail); process.exit(1); }
console.log('ALL PASS');
