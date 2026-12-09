export const SHIFT_START = 5 * 3600 + 20 * 60
// 停止计划出库和站台接续的时刻；线上列车全部回库后才结束游戏。
export const SHIFT_END = 22 * 3600 + 30 * 60

export const ACCEL = 1.1
export const DECEL = 1.3
export const EMERGENCY_DECEL = 3.9
// 安全和服务质量扣分均以一次实际发生的事件或运营时钟计。
export const EMERGENCY_BRAKE_SAFETY_PENALTY = 3
export const SIGNAL_OVERRUN_SAFETY_PENALTY = 10
export const ARRIVAL_DELAY_GRACE_SECONDS = 60
export const SERVICE_GAP_INITIAL_PENALTY = 5
export const SERVICE_GAP_PENALTY_PER_MINUTE = 3
export const DEFAULT_SPACING_KM = 1.6
// 停站与乘降时长均以游戏秒为单位。终点站与普通站相同。
// 数值比原 30/45/60 各少 10 秒，并取 0.6 秒仿真步长的整数倍，避免每站积下晚点。
export const BASE_DWELL = 19.8
export const INTERCHANGE_DWELL = 34.8
export const TERMINUS_DWELL = BASE_DWELL
export const SKIP_DWELL = 12
export const BOARD_RATE = 18
export const ALIGHT_RATE = 20
export const BOARD_WINDOW = 30
export const ALIGHT_BASE = 0.26
export const ALIGHT_HUB = 0.45
export const SAFETY_GAP = 240
export const BLOCK_LEN = 800
export const TRAIN_LEN = 140
// 目视前车的最远距离，从本车车头到前车车尾计算；信号预告不受此限制。
export const VISUAL_TRAIN_SIGHT_DISTANCE = 1300
export const DEPOT_APPROACH = 240
// 折返作业时长（游戏秒）：清客、道岔进路、存放线换端。出线后的站台停站另计。
export const TURNBACK_CLEAR_SECONDS = 20
export const TURNBACK_ROUTE_SECONDS = 20
export const TURNBACK_CHANGE_SECONDS = 60
export const MAX_DWELL = 60

// 线路图纵向几何。信号闭锁与 Board 必须共用这些值，确保列车图形越过
// 站台边界信号时，信号状态同步变化。
export const TRACK_STATION_PX = 50
export const TRACK_SECTION_PX = 58
export const TRACK_TRAIN_PX = 38
// 相邻列车在示意图上保留少量空隙，避免车体和紧急停车描边重叠。
export const TRACK_TRAIN_GAP_PX = 6
export const TRACK_TRAIN_OFFSET_PX = 6
export const TRACK_SIGNAL_PX = 8

// 游戏时钟换算：1× 档位下，现实 1 秒 ≈ 游戏 0.05 分钟（3 游戏秒）。
// 列车停站、发车间隔、行车间隔统计与客流到达均按游戏时钟推进，
// 保证班次时刻与实际服务间隔一致；列车物理运行、信号与突发事件处置仍按真实仿真时间推进。
export const TIME_SCALE = 3
// 单次物理积分步长上限（真实秒），避免大时间倍率下穿越信号机或跳过停站。
export const MAX_SUBSTEP = 0.2

// 事件间隔（真实秒）：数值越大，事件越稀疏。
export const EVENT_COOLDOWN_S = 3 * 3600 / TIME_SCALE
// 开局缓冲：进入班次后先不触发事件，留出熟悉操作的时间。
export const EVENT_INITIAL_DELAY = 45 * 60 / TIME_SCALE
export const MAX_EVENTS = 1
// 乘客不适等普通事件导致的额外停站时长（游戏秒）。
export const MEDICAL_DWELL = 60

// 列车在轨道上的实际移动速度倍率：不改变限速与速度显示，仅加速列车位移。
export const TRAIN_MOVE_SCALE = 3

export const OFFPEAK_HEADWAY = 7
// 发车间隔策略：固定间隔（游戏分钟）。
export const PEAK_HEADWAY = 3
export const CONTINUOUS_HEADWAY = 2

export const HUB_TRANSFERS = 3

export const transferCount = (tr: { line: string }[]) =>
  new Set(tr.map((t) => t.line)).size

export const CROWD_HUB = 360
export const CROWD_NORMAL = 200

export const DEMAND_SCALE = 24
