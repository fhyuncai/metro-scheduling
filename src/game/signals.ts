import {
  BLOCK_LEN,
  TRACK_STATION_PX,
  TRACK_TRAIN_OFFSET_PX,
  TRACK_TRAIN_PX,
  TRAIN_LEN,
  TRAIN_MOVE_SCALE,
  VISUAL_TRAIN_SIGHT_DISTANCE,
} from './constants'
import {
  blockSignalStopOffset,
  blockSignalCrossOffset,
  departureSignalStopAdvance,
  entrySignalCrossDistance,
  signalLampDistance,
  stationStopPosition,
  trackMetersPerPixel,
  trainDisplayClearance,
} from './geometry'
import type {
  BlockSignalState,
  DepartureSignalState,
  Dir,
  EntrySignalState,
  GameState,
  LineGeometry,
  SignalAspect,
  SignalControlMode,
  SignalRef,
  SignalRequestReason,
  SignalSystemState,
  TrainState,
} from './types'
import { signalFailureAt } from './signalFailure'
import { turnbackLocksSignal } from './turnbacks'

const EPSILON = 0.01

function makeBlocks(geo: LineGeometry) {
  return Array.from({ length: geo.blockCount }, (_, index) => ({
    index,
    start: index * BLOCK_LEN,
    end: Math.min(geo.total, (index + 1) * BLOCK_LEN),
    occupiedBy: null,
    reservedBy: null,
  }))
}

export function createSignalSystem(
  geo: LineGeometry,
  stationCount: number,
  loop: boolean,
): SignalSystemState {
  const departures: DepartureSignalState[] = []
  const entries: EntrySignalState[] = []
  const blockSignals: BlockSignalState[] = []
  for (let stationIdx = 0; stationIdx < stationCount; stationIdx++) {
    if (loop || stationIdx < stationCount - 1) {
      departures.push({ stationIdx, dir: 0, aspect: 'red', controlMode: 'auto', requestedBy: null, reason: null })
    }
    if (loop || stationIdx > 0) {
      departures.push({ stationIdx, dir: 1, aspect: 'red', controlMode: 'auto', requestedBy: null, reason: null })
    }
    entries.push({ stationIdx, dir: 0, aspect: 'green', controlMode: 'auto', onceFor: null })
    entries.push({ stationIdx, dir: 1, aspect: 'green', controlMode: 'auto', onceFor: null })
  }
  let blockOffset = 0
  for (let sectionIdx = 0; sectionIdx < geo.sectionBlocks.length; sectionIdx++) {
    const count = geo.sectionBlocks[sectionIdx]
    for (let boundaryIdx = 0; boundaryIdx < count - 1; boundaryIdx++) {
      const boundaryBlockIdx = blockOffset + boundaryIdx + 1
      blockSignals.push({
        sectionIdx,
        boundaryIdx,
        protectedBlockIdx: boundaryBlockIdx,
        dir: 0,
        aspect: 'green',
        controlMode: 'auto',
        onceFor: null,
      })
      blockSignals.push({
        sectionIdx,
        boundaryIdx,
        protectedBlockIdx: boundaryBlockIdx - 1,
        dir: 1,
        aspect: 'green',
        controlMode: 'auto',
        onceFor: null,
      })
    }
    blockOffset += count
  }
  return { blocks: [makeBlocks(geo), makeBlocks(geo)], departures, entries, blockSignals }
}

function normalizePosition(s: GameState, pos: number): number {
  if (s.line!.loop) {
    const total = s.geo!.total
    return ((pos % total) + total) % total
  }
  return Math.max(0, Math.min(s.geo!.total - EPSILON, pos))
}

function blockIndexAt(s: GameState, pos: number): number {
  return Math.max(
    0,
    Math.min(s.geo!.blockCount - 1, Math.floor(normalizePosition(s, pos) / BLOCK_LEN)),
  )
}

export { blockIndexAt }

// 自动区间信号保护前方一个闭塞。已预留表示进路已为前车建立，灯色保持绿；
// 列车进入该闭塞后转红，后车由同一份占用数据停车。
export function blockSignal(
  s: GameState,
  sectionIdx: number,
  boundaryIdx: number,
  dir: Dir,
) {
  return s.signals.blockSignals.find((signal) =>
    signal.sectionIdx === sectionIdx && signal.boundaryIdx === boundaryIdx && signal.dir === dir,
  )
}

function hasClearedApproachBlock(s: GameState, train: TrainState): boolean {
  if (train.state === 'out') return false
  if (train.state === 'turnback' && train.turnbackPhase !== 'platform' && train.turnbackPhase !== 'entering') return false
  const distance = signedDistanceFromStation(s, train, train.stopIdx, train.dir)
  const stopOffset = signalLampDistance(s, train.stopIdx, train.dir)
  return distance >= -stopOffset - 1 && distance <= TRAIN_LEN
}

export function trainOccupiedBlockIndexes(s: GameState, t: TrainState): number[] {
  if (t.depotMovement !== null) return []
  // 车头取中心后方一个极小量，避免正好压在站界上时把出站闭塞算成占用。
  const head = t.pos + (t.dir === 0 ? -EPSILON : EPSILON)
  const tail = t.pos + (t.dir === 0 ? -TRAIN_LEN : TRAIN_LEN)
  const indexes = new Set([blockIndexAt(s, head), blockIndexAt(s, tail)])
  const stationPos = s.geo!.km[t.stopIdx]
  const approachPos = stationPos + (t.dir === 0 ? -1 : 1)
  if (s.line!.loop || (approachPos >= 0 && approachPos < s.geo!.total)) {
    const approachBlock = blockIndexAt(s, approachPos)
    if (indexes.has(approachBlock) && hasClearedApproachBlock(s, t)) {
      // 到达停车标后由入站信号防护站台，起步时继续保持来车侧闭塞出清。
      indexes.delete(approachBlock)
    }
  }
  return [...indexes]
}

function departureSignal(s: GameState, stationIdx: number, dir: Dir) {
  return s.signals.departures.find((signal) => signal.stationIdx === stationIdx && signal.dir === dir)
}

function entrySignal(s: GameState, stationIdx: number, dir: Dir) {
  return s.signals.entries.find((signal) => signal.stationIdx === stationIdx && signal.dir === dir)
}

function outgoingBlockIndex(s: GameState, stationIdx: number, dir: Dir): number | null {
  const stationPos = s.geo!.km[stationIdx]
  const pos = stationPos + (dir === 0 ? EPSILON : -EPSILON)
  if (!s.line!.loop && (pos < 0 || pos > s.geo!.total)) return null
  return blockIndexAt(s, pos)
}

function blockAvailable(s: GameState, dir: Dir, index: number, trainId: string): boolean {
  const block = s.signals.blocks[dir][index]
  return (
    (block.occupiedBy === null || block.occupiedBy === trainId) &&
    (block.reservedBy === null || block.reservedBy === trainId)
  )
}

function platformOccupiedByOther(
  s: GameState,
  stationIdx: number,
  dir: Dir,
  trainId: string,
): boolean {
  return s.trains.some((train) => {
    if (train.id === trainId || train.state === 'out' || train.dir !== dir) return false
    if (train.depotMovement !== null) return false
    if (
      train.state === 'turnback' &&
      ['stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? '')
    ) return false
    if (train.stopIdx !== stationIdx) return false
    let distance = Math.abs(train.pos - s.geo!.km[stationIdx])
    if (s.line!.loop) distance = Math.min(distance, s.geo!.total - distance)
    return distance < TRAIN_LEN + 20
  })
}

function trainHasPassedSignal(s: GameState, signal: DepartureSignalState, train: TrainState): boolean {
  if (train.state !== 'run' || train.stopIdx !== signal.stationIdx) return false
  return signedDistanceFromStation(s, train, signal.stationIdx, signal.dir) > 1
}

// 入站信号位于线路图站台区域的入口边缘，而列车 pos 对应列车图形中心线。
// 将同一套像素几何换算为线路距离，确保车头越过画面中的信号机立即转红，
// 并保持到车尾完全离开站台区域。列车自身查询信号时会被排除，避免自锁。
function entrySignalRange(s: GameState, stationIdx: number, dir: Dir) {
  const metersPerPixel = trackMetersPerPixel(s, stationIdx, dir)
  const entryDistance = entrySignalCrossDistance(s, stationIdx, dir)
  const clearDistance =
    (TRACK_STATION_PX / 2 + TRACK_TRAIN_PX / 2 - TRACK_TRAIN_OFFSET_PX) *
    metersPerPixel
  return { entryDistance, clearDistance }
}

function signedDistanceFromStation(s: GameState, train: TrainState, stationIdx: number, dir: Dir) {
  const stationPos = s.geo!.km[stationIdx]
  let distance = dir === 0 ? train.pos - stationPos : stationPos - train.pos
  if (s.line!.loop) {
    const total = s.geo!.total
    distance = ((distance + total / 2) % total + total) % total - total / 2
  }
  return distance
}

export function entrySignalApproachDistance(s: GameState, stationIdx: number, dir: Dir): number {
  // train.ts 的 distance 已从 stationStopPosition（站心前一个灯距）计算，
  // 这里只需再退到信号机前，不应把灯距重复扣除一次。
  return entrySignalCrossDistance(s, stationIdx, dir)
}

function trainOccupiesEntryRange(
  s: GameState,
  train: TrainState,
  stationIdx: number,
  dir: Dir,
): boolean {
  if (train.state === 'out' || train.dir !== dir) return false
  if (train.state === 'turnback' && ['stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? '')) return false
  const { entryDistance, clearDistance } = entrySignalRange(s, stationIdx, dir)
  const distance = signedDistanceFromStation(s, train, stationIdx, dir)
  return distance >= -entryDistance - EPSILON && distance <= clearDistance + EPSILON
}

function entryBlockLocked(
  s: GameState,
  stationIdx: number,
  dir: Dir,
  exceptTrainId?: string,
): boolean {
  const current = exceptTrainId
    ? s.trains.find((train) => train.id === exceptTrainId)
    : null
  const currentDistance = current
    ? signedDistanceFromStation(s, current, stationIdx, dir)
    : null
  return s.trains.some((train) => {
    if (train.id === exceptTrainId) return false
    if (!trainOccupiesEntryRange(s, train, stationIdx, dir)) return false
    // 已进入站台范围的列车只受前方列车保护；后方列车触发的红灯位于其身后。
    const distance = signedDistanceFromStation(s, train, stationIdx, dir)
    return (
      currentDistance === null ||
      distance >= currentDistance - EPSILON
    )
  })
}

function clearRequest(signal: DepartureSignalState) {
  signal.aspect = 'red'
  signal.requestedBy = null
  signal.reason = null
}

function requestStillRelevant(signal: DepartureSignalState, train: TrainState): boolean {
  return train.stopIdx === signal.stationIdx || train.nextStopIdx === signal.stationIdx
}

function routeAvailable(s: GameState, signal: DepartureSignalState, trainId: string): boolean {
  const blockIdx = outgoingBlockIndex(s, signal.stationIdx, signal.dir)
  return (
    blockIdx !== null &&
    !platformOccupiedByOther(s, signal.stationIdx, signal.dir, trainId) &&
    blockAvailable(s, signal.dir, blockIdx, trainId)
  )
}

function evaluateDepartureSignal(s: GameState, signal: DepartureSignalState) {
  // Normalize live state created before signal controls were introduced (for example during HMR).
  signal.controlMode ??= 'auto'
  if (turnbackLocksSignal(s, 'departure', signal.stationIdx, signal.dir)) {
    signal.aspect = 'red'
    return
  }
  const failure = signalFailureAt(s, signal.stationIdx, signal.dir)
  // 故障使自动控制失效，人工开放仍由调度决定。
  if (failure && signal.controlMode === 'auto') {
    signal.aspect = 'red'
    return
  }
  if (!signal.requestedBy) {
    signal.aspect =
      signal.controlMode === 'open' ||
      signal.controlMode === 'once'
        ? 'green'
        : 'red'
    return
  }
  const train = s.trains.find((candidate) => candidate.id === signal.requestedBy)
  const passed = !!train && trainHasPassedSignal(s, signal, train)
  if (
    !train ||
    train.state === 'out' ||
    train.hold !== 'none' ||
    train.emergencyStop ||
    !requestStillRelevant(signal, train) ||
    passed
  ) {
    if (passed && signal.controlMode === 'once') {
      signal.controlMode = failure ? 'closed' : 'auto'
      if (failure?.signalFailure) failure.signalFailure.manualReleases++
    }
    clearRequest(signal)
    if (signal.controlMode !== 'auto') evaluateDepartureSignal(s, signal)
    return
  }
  const blockIdx = outgoingBlockIndex(s, signal.stationIdx, signal.dir)
  if (signal.controlMode === 'closed') {
    signal.aspect = 'red'
    return
  }
  if (signal.controlMode === 'open' || signal.controlMode === 'once') {
    if (blockIdx !== null && blockAvailable(s, signal.dir, blockIdx, train.id)) {
      s.signals.blocks[signal.dir][blockIdx].reservedBy = train.id
    }
    signal.aspect = 'green'
    return
  }
  if (
    blockIdx === null ||
    !routeAvailable(s, signal, train.id)
  ) {
    signal.aspect = 'red'
    return
  }
  s.signals.blocks[signal.dir][blockIdx].reservedBy = train.id
  signal.aspect = 'green'
}

function evaluateEntrySignal(s: GameState, signal: EntrySignalState) {
  signal.controlMode ??= 'auto'
  if (turnbackLocksSignal(s, 'entry', signal.stationIdx, signal.dir)) {
    signal.aspect = 'red'
    return
  }
  if (signal.onceFor) {
    const train = s.trains.find((candidate) => candidate.id === signal.onceFor)
    if (!train || train.stopIdx === signal.stationIdx || train.nextStopIdx !== signal.stationIdx) {
      signal.controlMode = 'auto'
      signal.onceFor = null
    }
  }
  if (signal.controlMode === 'once' && !signal.onceFor) {
    signal.onceFor =
      s.trains.find(
        (train) =>
          train.state === 'run' &&
          train.depotMovement === null &&
          train.dir === signal.dir &&
          train.nextStopIdx === signal.stationIdx &&
          train.stopIdx !== signal.stationIdx,
      )?.id ?? null
  }
  if (signal.controlMode === 'open' || signal.controlMode === 'once') {
    signal.aspect = 'green'
  } else if (signal.controlMode === 'closed') {
    signal.aspect = 'red'
  } else {
    signal.aspect = entryBlockLocked(s, signal.stationIdx, signal.dir) ? 'red' : 'green'
  }
}

function evaluateBlockSignal(s: GameState, signal: BlockSignalState) {
  signal.controlMode ??= 'auto'
  signal.onceFor ??= null
  const protectedBlock = s.signals.blocks[signal.dir][signal.protectedBlockIdx]
  if (signal.onceFor && protectedBlock?.occupiedBy === signal.onceFor) {
    signal.controlMode = 'auto'
    signal.onceFor = null
  }
  if (signal.controlMode === 'once' && !signal.onceFor) {
    const approachBlockIdx = signal.dir === 0
      ? signal.protectedBlockIdx - 1
      : signal.protectedBlockIdx + 1
    signal.onceFor = s.trains.find((train) =>
      train.state === 'run' && train.depotMovement === null && train.dir === signal.dir &&
      blockIndexAt(s, train.pos + (train.dir === 0 ? EPSILON : -EPSILON)) === approachBlockIdx,
    )?.id ?? null
  }
  if (signal.controlMode === 'open' || signal.controlMode === 'once') {
    signal.aspect = 'green'
  } else if (signal.controlMode === 'closed') {
    signal.aspect = 'red'
  } else {
    signal.aspect = !protectedBlock || protectedBlock.occupiedBy !== null ? 'red' : 'green'
  }
}

export function syncSignalSystem(s: GameState) {
  if (!s.signals.entries?.length || !Array.isArray(s.signals.blockSignals)) {
    const created = createSignalSystem(
      s.geo!,
      s.line!.stations.length,
      !!s.line!.loop,
    )
    if (!s.signals.entries?.length) s.signals.entries = created.entries
    if (!Array.isArray(s.signals.blockSignals)) s.signals.blockSignals = created.blockSignals
  }
  for (const directionBlocks of s.signals.blocks) {
    for (const block of directionBlocks) {
      block.occupiedBy = null
      block.reservedBy = null
    }
  }
  for (const train of s.trains) {
    const clearOfMainline = train.state === 'turnback' &&
      ['stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? '')
    if (train.state === 'out' || clearOfMainline || train.depotMovement !== null) continue
    for (const index of trainOccupiedBlockIndexes(s, train)) {
      const block = s.signals.blocks[train.dir][index]
      if (block.occupiedBy === null || block.occupiedBy === train.id) block.occupiedBy = train.id
    }
  }
  for (const signal of s.signals.departures) evaluateDepartureSignal(s, signal)
  for (const signal of s.signals.entries) evaluateEntrySignal(s, signal)
  for (const signal of s.signals.blockSignals) evaluateBlockSignal(s, signal)
}

export function requestDepartureSignal(
  s: GameState,
  train: TrainState,
  stationIdx: number,
  dir: Dir,
  reason: SignalRequestReason,
): SignalAspect {
  const signal = departureSignal(s, stationIdx, dir)
  if (!signal) return 'red'
  if (signal.requestedBy !== null && signal.requestedBy !== train.id) {
    // 已停靠列车的发车请求优先于后方列车的过站请求，避免后车占住请求后
    // 前车无法发车、后车又因站台占用无法通过的相互等待。
    if (reason === 'departure' && signal.reason === 'pass' && train.stopIdx === stationIdx) {
      clearRequest(signal)
    } else {
      return 'red'
    }
  }
  signal.requestedBy = train.id
  signal.reason = reason
  evaluateDepartureSignal(s, signal)
  return signal.aspect
}

export function departureSignalAspect(s: GameState, stationIdx: number, dir: Dir): SignalAspect {
  return departureSignal(s, stationIdx, dir)?.aspect ?? 'red'
}

// 远处过站列车先判断能否通过，不提前预留出站闭塞或占用人工开放一次的授权。
export function previewDepartureSignalAspect(s: GameState, train: TrainState, stationIdx: number, dir: Dir): SignalAspect {
  const signal = departureSignal(s, stationIdx, dir)
  if (!signal || turnbackLocksSignal(s, 'departure', stationIdx, dir)) return 'red'
  const mode = signal.controlMode ?? 'auto'
  if (mode === 'closed' || (mode === 'auto' && signalFailureAt(s, stationIdx, dir))) return 'red'
  if (signal.requestedBy && signal.requestedBy !== train.id) return 'red'
  if (mode === 'open' || mode === 'once') return 'green'
  return routeAvailable(s, signal, train.id) ? 'green' : 'red'
}

export function setSignalControlMode(
  s: GameState,
  signalType: 'entry' | 'departure',
  stationIdx: number,
  dir: Dir,
  mode: SignalControlMode,
) {
  const signal =
    signalType === 'departure'
      ? departureSignal(s, stationIdx, dir)
      : entrySignal(s, stationIdx, dir)
  if (!signal) return
  signal.controlMode = mode
  if (signalType === 'entry' && mode !== 'once') (signal as EntrySignalState).onceFor = null
  if (signalType === 'departure') evaluateDepartureSignal(s, signal as DepartureSignalState)
  else evaluateEntrySignal(s, signal as EntrySignalState)
}

export function setBlockSignalControlMode(
  s: GameState,
  sectionIdx: number,
  boundaryIdx: number,
  dir: Dir,
  mode: SignalControlMode,
) {
  const signal = blockSignal(s, sectionIdx, boundaryIdx, dir)
  if (!signal) return
  signal.controlMode = mode
  if (mode !== 'once') signal.onceFor = null
  evaluateBlockSignal(s, signal)
}

export function entrySignalAspect(s: GameState, stationIdx: number, dir: Dir): SignalAspect {
  return entrySignal(s, stationIdx, dir)?.aspect ?? 'green'
}

// 列车自身刚越过信号机时，允许它完成进站；其余列车仍受该信号的闭锁保护。
export function entrySignalAspectForTrain(
  s: GameState,
  stationIdx: number,
  dir: Dir,
  trainId: string,
): SignalAspect {
  const signal = entrySignal(s, stationIdx, dir)
  if (!signal) return 'green'
  const train = s.trains.find((candidate) => candidate.id === trainId)
  if (train) {
    // 信号已经位于车头后方时，不论它随后转红或退出超驰，都不再控制本列车。
    const distance = signedDistanceFromStation(s, train, stationIdx, dir)
    if (distance >= -entrySignalCrossDistance(s, stationIdx, dir) - EPSILON) return 'green'
  }
  if (turnbackLocksSignal(s, 'entry', stationIdx, dir)) return 'red'
  if (signal.controlMode === 'open') return 'green'
  if (signal.controlMode === 'once') return !signal.onceFor || signal.onceFor === trainId ? 'green' : 'red'
  if (signal.controlMode === 'closed') return 'red'
  // 当前列车越过信号后不会被自身触发的红灯卡住，但仍受其他占用列车保护。
  return entryBlockLocked(s, stationIdx, dir, trainId) ? 'red' : 'green'
}

function stopLimit(distance: number, dt: number, decel: number): number {
  if (distance <= 0) return 0
  // 位移按 TRAIN_MOVE_SCALE 放大；为下一积分步留余量，避免低速时撞到硬停车边界。
  const lag = decel * TRAIN_MOVE_SCALE * dt
  return Math.max(0, -lag + Math.sqrt(lag * lag + 2 * decel * distance))
}

function blockSignalAllowsTrain(
  signal: BlockSignalState,
  trainId: string,
  claim = true,
): boolean | null {
  if (signal.controlMode === 'closed') return false
  if (signal.controlMode === 'open') return true
  if (signal.controlMode === 'once') {
    if (!signal.onceFor && claim) signal.onceFor = trainId
    return !signal.onceFor || signal.onceFor === trainId
  }
  return null
}

interface LocatedSignal {
  ref: SignalRef
  orderPosition: number
  crossingPosition: number
}

export function signalRefKey(ref: SignalRef): string {
  return ref.type === 'block'
    ? `block:${ref.sectionIdx}:${ref.boundaryIdx}:${ref.dir}`
    : `${ref.type}:${ref.stationIdx}:${ref.dir}`
}

// 统一排列该方向的入站、出站和区间信号，供越灯检测与相邻信号防护使用。
function signalLocations(s: GameState, dir: Dir): LocatedSignal[] {
  const sign = dir === 0 ? 1 : -1
  const normalize = (pos: number) => s.line!.loop ? ((pos % s.geo!.total) + s.geo!.total) % s.geo!.total : pos
  const entries: LocatedSignal[] = s.signals.entries.filter((signal) => signal.dir === dir).map((signal) => ({
    ref: { type: 'entry', stationIdx: signal.stationIdx, dir },
    orderPosition: normalize(s.geo!.km[signal.stationIdx] - sign * EPSILON),
    crossingPosition: normalize(s.geo!.km[signal.stationIdx] - sign * entrySignalCrossDistance(s, signal.stationIdx, dir)),
  }))
  const departures: LocatedSignal[] = s.signals.departures.filter((signal) => signal.dir === dir).map((signal) => ({
    ref: { type: 'departure', stationIdx: signal.stationIdx, dir },
    orderPosition: normalize(s.geo!.km[signal.stationIdx] + sign * EPSILON),
    crossingPosition: normalize(stationStopPosition(s, signal.stationIdx, dir) - sign *
      departureSignalStopAdvance(s, signal.stationIdx, dir) + sign * signalLampDistance(s, signal.stationIdx, dir)),
  }))
  const blocks: LocatedSignal[] = s.signals.blockSignals.filter((signal) => signal.dir === dir).map((signal) => {
    const boundary = (dir === 0 ? signal.protectedBlockIdx : signal.protectedBlockIdx + 1) * BLOCK_LEN
    return {
      ref: { type: 'block', sectionIdx: signal.sectionIdx, boundaryIdx: signal.boundaryIdx, dir },
      orderPosition: normalize(boundary),
      crossingPosition: normalize(boundary - sign * blockSignalCrossOffset(s, signal.sectionIdx, signal.boundaryIdx, dir)),
    }
  })
  return [...entries, ...departures, ...blocks].sort((a, b) => sign * (a.orderPosition - b.orderPosition))
}

function signalIsRedForTrain(s: GameState, ref: SignalRef, train: TrainState): boolean {
  if (ref.type === 'entry') {
    const signal = entrySignal(s, ref.stationIdx, ref.dir)
    if (!signal || turnbackLocksSignal(s, 'entry', ref.stationIdx, ref.dir)) return !!signal
    if (signal.controlMode === 'closed') return true
    if (signal.controlMode === 'open') return false
    if (signal.controlMode === 'once') return !!signal.onceFor && signal.onceFor !== train.id
    return entryBlockLocked(s, ref.stationIdx, ref.dir, train.id)
  }
  if (ref.type === 'departure') {
    const signal = departureSignal(s, ref.stationIdx, ref.dir)
    return !!signal && (signal.aspect === 'red' || (!!signal.requestedBy && signal.requestedBy !== train.id))
  }
  const signal = blockSignal(s, ref.sectionIdx, ref.boundaryIdx, ref.dir)
  if (!signal) return false
  const authority = blockSignalAllowsTrain(signal, train.id, false)
  return authority === false || (authority === null && !blockAvailable(s, ref.dir, signal.protectedBlockIdx, train.id))
}

// 只在紧急制动时调用。越过真实信号位置才算越灯，而不是越过留出的停车余量。
export function redSignalsCrossed(s: GameState, train: TrainState, advance: number): SignalRef[] {
  if (advance <= 0 || train.depotMovement !== null || (train.overrideEnabled && train.overrideSignals)) return []
  const sign = train.dir === 0 ? 1 : -1
  return signalLocations(s, train.dir).flatMap(({ ref, crossingPosition }) => {
    let distance = sign * (crossingPosition - train.pos)
    if (s.line!.loop) distance = ((distance % s.geo!.total) + s.geo!.total) % s.geo!.total
    return distance >= -EPSILON && distance <= advance + EPSILON && signalIsRedForTrain(s, ref, train) ? [ref] : []
  })
}

// 越灯后同向相邻三架信号常闭；不设置事件级自动恢复，允许调度逐架修改。
export function closeOverrunSignals(s: GameState, ref: SignalRef): SignalRef[] {
  const signals = signalLocations(s, ref.dir)
  const index = signals.findIndex((item) => signalRefKey(item.ref) === signalRefKey(ref))
  if (index < 0) return []
  const refs: SignalRef[] = []
  for (const offset of [-1, 0, 1]) {
    let i = index + offset
    if (s.line!.loop) i = (i + signals.length) % signals.length
    if (i < 0 || i >= signals.length) continue
    const target = signals[i].ref
    if (refs.some((item) => signalRefKey(item) === signalRefKey(target))) continue
    if (target.type === 'block') setBlockSignalControlMode(s, target.sectionIdx, target.boundaryIdx, target.dir, 'closed')
    else setSignalControlMode(s, target.type, target.stationIdx, target.dir, 'closed')
    refs.push(target)
  }
  return refs
}

export function movementSignalLimit(
  s: GameState,
  train: TrainState,
  dt: number,
  decel: number,
  ignoreBlocks = false,
): {
  speedLimit: number | null
  stopDistance: number | null
  signalSpeedLimit: number | null
  signalStopDistance: number | null
  separationSpeedLimit: number | null
  separationStopDistance: number | null
  aheadTrainNum: number | null
  aheadTrainSpeed: number | null
} {
  const total = s.geo!.total
  let speedLimit: number | null = null
  let stopDistance: number | null = null
  let signalSpeedLimit: number | null = null
  let signalStopDistance: number | null = null
  let separationSpeedLimit: number | null = null
  let separationStopDistance: number | null = null
  let aheadTrain: TrainState | null = null

  // 同方向列车按实际车长排队；即使两车因站台停车处于同一闭塞，也不能重叠。
  let nearestTrainDistance = Infinity
  const trainIndex = s.trains.findIndex((candidate) => candidate.id === train.id)
  for (let i = 0; i < s.trains.length; i++) {
    const other = s.trains[i]
    if (
      other.id === train.id ||
      other.state === 'out' ||
      (other.state === 'turnback' && ['stored', 'awaiting_out', 'exiting'].includes(other.turnbackPhase ?? '')) ||
      other.depotMovement !== null ||
      other.dir !== train.dir
    ) continue
    let distance = train.dir === 0 ? other.pos - train.pos : train.pos - other.pos
    if (s.line!.loop) distance = ((distance % total) + total) % total
    if (Math.abs(distance) <= EPSILON && i < trainIndex) {
      nearestTrainDistance = 0
      aheadTrain = other
    }
    if (distance > EPSILON && distance < nearestTrainDistance) {
      nearestTrainDistance = distance
      aheadTrain = other
    }
  }

  if (!ignoreBlocks) {
    const current = blockIndexAt(s, train.pos + (train.dir === 0 ? EPSILON : -EPSILON))
    let block = current
    const boundary = train.dir === 0
      ? Math.min(total, (current + 1) * BLOCK_LEN)
      : current * BLOCK_LEN
    const firstDistance = train.dir === 0 ? boundary - train.pos : train.pos - boundary
    const brakingDistance = train.speed * train.speed / (2 * Math.max(1e-6, decel)) +
      train.speed * dt * TRAIN_MOVE_SCALE + BLOCK_LEN
    // 高速列车可能需要跨越多个闭塞的制动距离。只预留紧邻的闭塞，远处信号仅预看。
    for (let ahead = 0; ahead < s.geo!.blockCount - 1; ahead++) {
      const distance = firstDistance + ahead * BLOCK_LEN
      if (ahead > 0 && distance > brakingDistance) break
      let next = train.dir === 0 ? block + 1 : block - 1
      if (s.line!.loop) {
        if (next >= s.geo!.blockCount) next = 0
        if (next < 0) next = s.geo!.blockCount - 1
      } else if (next < 0 || next >= s.geo!.blockCount) break
      const intervalSignal = s.signals.blockSignals.find((candidate) =>
        candidate.dir === train.dir && candidate.protectedBlockIdx === next,
      )
      // 只有实际设置了区间信号的内部闭塞边界才由这里控制；站界由进、出站
      // 信号单独防护，车站信号的人工模式不会越级授权远处区间信号。
      if (intervalSignal) {
        const intervalAuthority = blockSignalAllowsTrain(intervalSignal, train.id, ahead === 0)
        const available = blockAvailable(s, train.dir, next, train.id)
        if (intervalAuthority === true || (intervalAuthority !== false && available)) {
          // 人工放行后同一闭塞可能有多车，后车不能抢占前车即将进入的闭塞。
          if (ahead === 0 && available && nearestTrainDistance > distance + EPSILON) {
            s.signals.blocks[train.dir][next].reservedBy = train.id
          }
        } else {
          const offset = blockSignalStopOffset(
            s,
            intervalSignal.sectionIdx,
            intervalSignal.boundaryIdx,
            train.dir,
          )
          const remaining = distance - offset
          // 停车点仍在前方时，停在灯的近端。已越过停车点的列车继续服从前方信号和车距限制。
          const toSignal = distance - blockSignalCrossOffset(s, intervalSignal.sectionIdx, intervalSignal.boundaryIdx, train.dir)
          if (remaining > -0.5 || toSignal >= -EPSILON) {
            signalStopDistance = Math.max(0, remaining)
            signalSpeedLimit = stopLimit(signalStopDistance, dt, decel)
            stopDistance = signalStopDistance
            speedLimit = signalSpeedLimit
            break
          }
        }
      }
      block = next
    }
  }

  // 前车车尾尚未进入目视范围时，司机只响应车载信号，不按前车预减速。
  const visibleAhead = nearestTrainDistance <= TRAIN_LEN + VISUAL_TRAIN_SIGHT_DISTANCE ? aheadTrain : null
  if (visibleAhead) {
    const clearance = Math.max(TRAIN_LEN + 2, trainDisplayClearance(s, visibleAhead.pos, train.dir))
    separationStopDistance = Math.max(0, nearestTrainDistance - clearance)
    separationSpeedLimit = stopLimit(separationStopDistance, dt, decel)
    if (stopDistance === null || separationStopDistance < stopDistance) {
      stopDistance = separationStopDistance
      speedLimit = separationSpeedLimit
    }
  }

  return {
    speedLimit,
    stopDistance,
    signalSpeedLimit,
    signalStopDistance,
    separationSpeedLimit,
    separationStopDistance,
    aheadTrainNum: visibleAhead?.num ?? null,
    aheadTrainSpeed: visibleAhead?.speed ?? null,
  }
}

export function stationSignalLimit(distance: number, dt: number, decel: number): number {
  return stopLimit(distance, dt, decel)
}

export function canDispatchFromStation(
  s: GameState,
  stationIdx: number,
  dir: Dir,
): boolean {
  syncSignalSystem(s)
  // 车库列车先驶入首站，因此只需服从首站入站信号；列车到站后再由出站信号
  // 防护首个正线闭塞。此前直接检查出站闭塞，会导致站台已经空闲仍延后发车。
  return entrySignalAspect(s, stationIdx, dir) === 'green'
}

export function cancelSignalRequests(s: GameState, trainId: string) {
  for (const signal of s.signals.departures) {
    if (signal.requestedBy === trainId) clearRequest(signal)
  }
  for (const blocks of s.signals.blocks) {
    for (const block of blocks) {
      if (block.reservedBy === trainId) block.reservedBy = null
    }
  }
}

export function signalRestrictionReason(
  s: GameState,
  type: 'entry' | 'departure' | 'block',
  target: number,
  dir: Dir,
  boundaryIdx = 0,
): string {
  const signal = type === 'block' ? blockSignal(s, target, boundaryIdx, dir)
    : type === 'entry' ? entrySignal(s, target, dir) : departureSignal(s, target, dir)
  if (!signal) return '此方向未设置该信号'
  if (type !== 'block' && turnbackLocksSignal(s, type, target, dir)) return '折返道岔进路锁闭，等待列车通过'
  if (signal.controlMode === 'closed') return '调度设置常闭，需手动解除'
  if (type === 'departure' && signal.controlMode === 'auto' && signalFailureAt(s, target, dir)) return '信号设备故障，等待人工授权或修复'
  if (signal.aspect === 'green') return signal.controlMode === 'auto' ? '自动进路条件满足' : '人工授权开放'
  if (type === 'entry') {
    const occupant = s.trains.find((train) => trainOccupiesEntryRange(s, train, target, dir))
    if (occupant) return `等待 #${occupant.num} 列车车尾离开站台防护范围`
  }
  const blockIdx = type === 'block'
    ? (signal as BlockSignalState).protectedBlockIdx
    : type === 'departure' ? outgoingBlockIndex(s, target, dir) : null
  if (blockIdx !== null) {
    const block = s.signals.blocks[dir][blockIdx]
    const ownerId = block?.occupiedBy ?? block?.reservedBy
    const owner = s.trains.find((train) => train.id === ownerId)
    if (owner) return `前方闭塞由 #${owner.num} ${block?.occupiedBy ? '占用' : '预留'}，等待出清`
  }
  return type === 'departure' ? '等待列车请求发车进路' : '等待前方防护区段腾空'
}
