// 验证 Windows 免编译输入驱动的键码映射、命令转换与内嵌 PowerShell 脚本结构。
const {
  VK,
  resolveVirtualKey,
  toModifierKeys,
  toBridgeCommand,
  buildPowerShellScript,
} = await import('../packages/desktop/src/main/services/windows-input-bridge.ts')

const results = []
function check(name, passed) {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

check('字母键映射为 VK_A（大小写一致）', resolveVirtualKey('a') === 0x41 && resolveVirtualKey('A') === 0x41)
check('数字键映射为 VK_1', resolveVirtualKey('1') === 0x31)
check('功能键 F5 映射正确', resolveVirtualKey('F5') === 0x74)
check('方向键映射', resolveVirtualKey('ArrowUp') === VK.ArrowUp && resolveVirtualKey('ArrowLeft') === VK.ArrowLeft)
check('回车与空格映射', resolveVirtualKey('Enter') === VK.Enter && resolveVirtualKey(' ') === VK.Space)
check('code 兜底映射', resolveVirtualKey('', 'KeyZ') === 0x5a && resolveVirtualKey('', 'Digit7') === 0x37)
check('未知键返回 null', resolveVirtualKey('UnknownKey') === null)

check(
  '修饰键掩码展开为虚拟键数组',
  JSON.stringify(toModifierKeys(1 | 2 | 4 | 8)) === JSON.stringify([VK.Shift, VK.Ctrl, VK.Alt, VK.Win]),
)
check('无修饰键返回空数组', toModifierKeys(0).length === 0)

check(
  '鼠标移动转换为坐标命令',
  JSON.stringify(toBridgeCommand({ type: 'mouse-move', x: 12.6, y: 8.2, screenWidth: 100, screenHeight: 100 })) ===
    JSON.stringify({ t: 'move', x: 13, y: 8 }),
)
check(
  '相对位移转换为 relmove 命令',
  JSON.stringify(toBridgeCommand({ type: 'mouse-move-relative', deltaX: 7.4, deltaY: -3.6 })) ===
    JSON.stringify({ t: 'relmove', dx: 7, dy: -4 }),
)
check(
  '鼠标按键转换为 down 命令',
  JSON.stringify(toBridgeCommand({ type: 'mouse-down', button: 'right', x: 1, y: 1, screenWidth: 2, screenHeight: 2 })) ===
    JSON.stringify({ t: 'down', b: 'right' }),
)
check(
  '滚轮方向转换为 ±1',
  toBridgeCommand({ type: 'mouse-wheel', deltaX: 0, deltaY: -120, x: 0, y: 0 })?.d === 1 &&
    toBridgeCommand({ type: 'mouse-wheel', deltaX: 0, deltaY: 120, x: 0, y: 0 })?.d === -1,
)
check(
  '按键按下携带修饰键',
  JSON.stringify(toBridgeCommand({ type: 'key-down', key: 'a', code: 'KeyA', modifiers: 2 })) ===
    JSON.stringify({ t: 'keydown', vk: 0x41, mods: [VK.Ctrl] }),
)
check(
  '文本输入转换为 text 命令',
  JSON.stringify(toBridgeCommand({ type: 'text', text: '你好' })) === JSON.stringify({ t: 'text', s: '你好' }),
)
check(
  '无法映射的按键被安全丢弃',
  toBridgeCommand({ type: 'key-down', key: 'Unknown', code: '', modifiers: 0 }) === null,
)

const script = buildPowerShellScript()
check('脚本包含 SendInput 与键位 P/Invoke', script.includes('SendInput') && script.includes('SetCursorPos') && script.includes('VkKeyScanW'))
check('脚本启用 Per-Monitor V2 DPI 感知', script.includes('SetProcessDpiAwarenessContext') && script.includes('new IntPtr(-4)'))
check('脚本由 C# 常驻读取 JSON 命令', script.includes('Report("READY")') && script.includes('Console.ReadLine()') && script.includes('JavaScriptSerializer'))
check('脚本支持输入桌面跟随与 SAS 命令', script.includes('"sync-desktop"') && script.includes('SendSAS'))
// 修饰键按状态增减：按住 Ctrl 点第二个键时不得被第一个键的 keyup 提前抬起。
check('修饰键按 pressedModifiers 状态增减', script.includes('pressedModifiers') && script.includes('IsModifier'))
check('桌面跟随失败后立即重试（不吃节流）', script.includes('lastSyncFailed'))
check('注入跑在专用工作线程并挂住主进程', script.includes('new System.Threading.Thread(Loop)') && script.includes('worker.Join()'))
check('脚本覆盖鼠标、键盘与文本命令', ['move', 'down', 'keydown', 'text'].every((kind) => script.includes(`"${kind}"`)))
check('脚本包含相对位移分支（不带 ABSOLUTE 标志）', script.includes('"relmove"') && script.includes('Mouse(MOVE, 0, Int(command, "dx"), Int(command, "dy"))'))
check('脚本避免 PowerShell switch 解析器问题', !script.includes('switch ($cmd.t)') && !script.includes('ConvertFrom-Json'))
check('脚本引用 JSON 序列化程序集', script.includes('System.Web.Extensions.dll'))
const opens = (script.match(/@'\n/g) ?? []).length
const closes = (script.match(/\n'@/g) ?? []).length
check('C# here-string 成对闭合', opens === 1 && closes === 1)

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length === 0 ? 0 : 1
