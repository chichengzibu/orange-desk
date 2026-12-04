import type { MessageKey } from '../i18n'
import type { GamepadAction, GamepadMapping } from './gamepad-bridge'

/**
 * 游戏键位预设：把手柄标准按键（W3C 通用手柄 0–17 索引）映射成
 * 常见游戏类型的键鼠动作。用户连接手柄后可一键套用预设，再微调。
 */

const key = (name: string, code = `Key${name.toUpperCase()}`): GamepadAction => ({
  type: 'key',
  key: name,
  code,
})
const arrow = (name: 'up' | 'down' | 'left' | 'right'): GamepadAction => ({
  type: 'key',
  key: `arrow${name}`,
  code: `Arrow${name.charAt(0).toUpperCase()}${name.slice(1)}`,
})
const mouseButton = (button: 'left' | 'right' | 'middle'): GamepadAction => ({
  type: 'mouse-button',
  button,
})
const none: GamepadAction = { type: 'none' }

export interface GamePreset {
  id: string
  /** i18n 词典键。 */
  labelKey: MessageKey
  mapping: Omit<GamepadMapping, 'enabled'>
}

/** 标准通用手柄（与 DEFAULT_GAMEPAD_MAPPING 一致）。 */
const GENERIC: Omit<GamepadMapping, 'enabled'> = {
  buttons: {
    0: key('space', 'Space'),
    1: none,
    2: key('r'),
    3: key('t'),
    4: key('q'),
    5: key('e'),
    6: mouseButton('left'),
    7: mouseButton('right'),
    8: key('m'),
    9: none,
    12: arrow('up'),
    13: arrow('down'),
    14: arrow('left'),
    15: arrow('right'),
  },
  leftStickAsArrows: true,
  rightStickAsMouse: true,
}

/** FPS / 射击：左摇杆 WASD 移动、右摇杆鼠标、RT 射击、LT 瞄准、A 跳跃。 */
const FPS: Omit<GamepadMapping, 'enabled'> = {
  buttons: {
    0: key('space', 'Space'), // A → 跳跃
    1: key('c'), // B → 下蹲
    2: key('e'), // X → 交互
    3: key('r'), // Y → 换弹
    4: key('1'), // LB → 武器 1
    5: key('2'), // RB → 武器 2
    6: mouseButton('right'), // LT → 瞄准
    7: mouseButton('left'), // RT → 射击
    8: key('escape'), // Back → 菜单
    9: none,
    10: key('shift', 'ShiftLeft'), // L3 → 冲刺
    11: none,
    12: key('e'),
    13: key('q'),
    14: none,
    15: none,
  },
  // FPS 移动用 WASD：左摇杆映射 W/A/S/D 由 leftStickAsArrows 提供方向键，
  // 多数 FPS 同时接受方向键；视角交给右摇杆鼠标。
  leftStickAsArrows: true,
  rightStickAsMouse: true,
}

/** 赛车：右摇杆鼠标不用，左摇杆方向盘，RT 油门 / LT 刹车。 */
const RACING: Omit<GamepadMapping, 'enabled'> = {
  buttons: {
    0: key('space', 'Space'), // 手刹
    1: none,
    2: key('n'), // 氮气
    3: none,
    4: key('7'),
    5: key('9'),
    6: key('w'), // LT 刹车（部分游戏用 S）
    7: key('s'), // RT 油门
    8: none,
    9: key('escape'),
    12: arrow('up'),
    13: arrow('down'),
    14: arrow('left'),
    15: arrow('right'),
  },
  leftStickAsArrows: true,
  rightStickAsMouse: false,
}

/** 动作 / RPG：技能栏 QWER、翻滚 Shift、交互 F。 */
const ACTION: Omit<GamepadMapping, 'enabled'> = {
  buttons: {
    0: key('space', 'Space'),
    1: key('shift', 'ShiftLeft'),
    2: key('q'),
    3: key('f'),
    4: key('r'),
    5: key('e'),
    6: key('w'),
    7: key('d'),
    8: key('tab'),
    9: key('escape'),
    12: arrow('up'),
    13: arrow('down'),
    14: arrow('left'),
    15: arrow('right'),
  },
  leftStickAsArrows: true,
  rightStickAsMouse: true,
}

/** 复古 / 平台跳跃：方向键 + A 跳 B 攻击，双摇杆均关闭。 */
const PLATFORMER: Omit<GamepadMapping, 'enabled'> = {
  buttons: {
    0: key('space', 'Space'),
    1: mouseButton('left'),
    2: key('x'),
    3: key('z'),
    4: none,
    5: none,
    6: none,
    7: none,
    8: key('backspace'),
    9: key('enter'),
    12: arrow('up'),
    13: arrow('down'),
    14: arrow('left'),
    15: arrow('right'),
  },
  leftStickAsArrows: true,
  rightStickAsMouse: false,
}

/** 预设列表（顺序即设置页下拉顺序）。 */
export const GAME_PRESETS: readonly GamePreset[] = [
  { id: 'generic', labelKey: 'settings.presetGeneric', mapping: GENERIC },
  { id: 'fps', labelKey: 'settings.presetFps', mapping: FPS },
  { id: 'racing', labelKey: 'settings.presetRacing', mapping: RACING },
  { id: 'action', labelKey: 'settings.presetAction', mapping: ACTION },
  { id: 'platformer', labelKey: 'settings.presetPlatformer', mapping: PLATFORMER },
]

/** 按 id 套用预设；未知 id 返回 null。保留调用方当前的 enabled 状态。 */
export function applyGamePreset(presetId: string, currentEnabled: boolean): GamepadMapping | null {
  const preset = GAME_PRESETS.find((item) => item.id === presetId)
  if (!preset) return null
  return {
    enabled: currentEnabled,
    buttons: { ...preset.mapping.buttons },
    leftStickAsArrows: preset.mapping.leftStickAsArrows,
    rightStickAsMouse: preset.mapping.rightStickAsMouse,
  }
}
