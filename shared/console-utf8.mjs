// ============================================================================
//  将控制台代码页设为 UTF-8，解决中文乱码。
//
//  现象：日志中的中文显示为乱码。
//  原因：Windows 控制台默认代码页为 936（GBK），而 Node 与 Electron 写入 stdout
//        的内容为 UTF-8 字节，读取方按错误编码解析。
//
//  不能仅依赖启动脚本中的 chcp 65001：
//    · 从其他位置启动（命令行、其他脚本、IDE 终端）时该命令不存在；
//    · Electron 启动过程中会将其重置为 936，仅靠脚本设置不可靠。
//  由程序自身设置一次，可覆盖各种启动方式。
//
//  该模块是唯一修改控制台状态的位置，因此独立成文件：
//  backends/win32.mjs 只读，不执行写操作。
// ============================================================================

import koffi from 'koffi';

/**
 * 将当前控制台设为 UTF-8。没有控制台时（输出重定向或 GUI 方式启动）返回 false。
 * @returns 是否设置成功
 */
export function useUtf8Console() {
  if (process.platform !== 'win32') return false;
  try {
    const k32 = koffi.load('kernel32.dll');
    // 输出代码页控制写入字节的显示编码，输入代码页控制输入字符的解析编码。
    // 两者均需设置，否则交互式脚本中输入中文仍会乱码。
    k32.func('bool SetConsoleOutputCP(uint32)')(65001);
    k32.func('bool SetConsoleCP(uint32)')(65001);
    return true;
  } catch {
    return false;   // 无控制台（管道或重定向）时调用无实际作用
  }
}
