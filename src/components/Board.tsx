import { Fragment, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type {
  Action,
  DepotId,
  DepotState,
  Dir,
  GameState,
  SignalControlMode,
  TrainState,
} from '../game/types'
import { LINE_MAP } from '../game/data'
import {
  CROWD_HUB,
  CROWD_NORMAL,
  DEPOT_APPROACH,
  HUB_TRANSFERS,
  TIME_SCALE,
  TRACK_SECTION_PX,
  TRACK_STATION_PX,
  TRACK_TRAIN_OFFSET_PX,
  TRACK_TRAIN_PX,
} from '../game/constants'
import { EVENT_DEFS } from '../game/events'
import { fmtClock, fmtCountdown, toClock } from '../game/engine'
import { atCurrentStation } from '../game/train'
import { signalFailureAt, signalFailureStatus, signalRepairComplete } from '../game/signalFailure'
import IncidentPanel from './IncidentPanel'
import { effectiveDepotHeadwayMin } from '../game/scenarios'
import {
  blockSignal,
  departureSignalAspect,
  entrySignalAspect,
  signalRestrictionReason,
} from '../game/signals'
import { stationStopPosition, trackSectionPixelSpan } from '../game/geometry'
import { defaultPeakTurnbackStation, isTurnbackStation } from '../game/infrastructure'
import {
  canOperateTurnbackRoute,
  turnbackFacility,
  turnbackDoorsOpen,
  turnbackSignalLockLabel,
  turnbackTrain,
  turnbackTrainVisibleOnTrack,
  turnbackWaitingReason,
} from '../game/turnbacks'
import { depotServiceHeadwayMin, DIR_CRUISE_KMH, directionCruise, plannedArrivalAt, scheduledShortTurns, sectionHeadwayMin, stationUpcomingTrains } from '../game/servicePlan'
import { depotWaitingReason, trainWaitingReason } from '../game/operations'

// 站点高度正好容纳一列车；这些值也用于信号闭锁的站台范围判定。
const PLAT_H = TRACK_STATION_PX
const SEG_H = TRACK_SECTION_PX
const DEPOT_H = 58
// 信号机中心位于车站区域上下边界，分别防护进站与出站方向。
const SIG_EDGE = PLAT_H / 2
const TRAIN_OFFSET = TRACK_TRAIN_OFFSET_PX

type Tip = {
  kind: 'train' | 'station' | 'depot' | 'signal'
  id: string
  ax: number
  ay: number
  aw: number
  ah: number
  pinned: boolean
}
type ConfirmState = { title: string; desc: string; onOk: () => void }
type OverrideDraft = { trainId: string; speed: number; passSignals: boolean }

const useLineColor = (l: string) => LINE_MAP.get(l)?.color ?? '#8fa1bd'

function doorState(s: GameState, t: TrainState): 'open' | 'closed' {
  if (t.state === 'turnback' && turnbackDoorsOpen(s, t)) return 'open'
  if (t.state === 'dwell' && t.dwellTotal > 0 && t.dwellT > t.dwellTotal * 0.35) return 'open'
  return 'closed'
}

export default function Board({
  s,
  dispatch,
}: {
  s: GameState
  dispatch: (a: Action) => void
}) {
  const [tip, setTip] = useState<Tip | null>(null)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [speedLimitTrain, setSpeedLimitTrain] = useState<TrainState | null>(null)
  const [overrideDraft, setOverrideDraft] = useState<OverrideDraft | null>(null)
  const [expressDraft, setExpressDraft] = useState<{ trainId: string; stops: number[] } | null>(null)
  const [turnbackDraft, setTurnbackDraft] = useState<string | null>(null)
  const [cruiseDir, setCruiseDir] = useState<Dir | null>(null)
  const closeTimer = useRef<number | null>(null)
  const boardRef = useRef<HTMLDivElement | null>(null)
  const focusStation = s.signalFocus?.stationIdx
  const focusDir = s.signalFocus?.dir
  const focusSequence = s.signalFocus?.sequence
  useEffect(() => {
    if (focusStation === undefined || focusDir === undefined) return
    const id = `departure:${focusStation}:${focusDir}`
    const button = boardRef.current?.querySelector<HTMLButtonElement>(`[data-signal="${id}"]`)
    if (!button) return
    button.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = button.getBoundingClientRect()
    setTip({ kind: 'signal', id, ax: r.left, ay: r.top, aw: r.width, ah: r.height, pinned: true })
  }, [focusStation, focusDir, focusSequence])
  const controlKind = s.controlFocus?.kind
  const controlId = s.controlFocus?.id
  const controlSequence = s.controlFocus?.sequence
  useEffect(() => {
    if (!controlKind || controlId === undefined) return
    const selector = controlKind === 'signal' ? `[data-signal="${controlId}"]` : `[data-control="${controlKind}:${controlId}"]`
    const element = boardRef.current?.querySelector<HTMLElement>(selector)
    if (!element) return
    element.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = element.getBoundingClientRect()
    setTip({ kind: controlKind, id: controlId, ax: r.left, ay: r.top, aw: r.width, ah: r.height, pinned: true })
  }, [controlKind, controlId, controlSequence])
  const [isTouch] = useState(
    () =>
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(any-pointer: coarse)').matches === true ||
        (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)),
  )

  const n = s.line!.stations.length
  const km = s.geo!.km
  const loop = !!s.line!.loop
  const sections = loop ? n : n - 1
  const sectionPixelSpans = s.geo!.sectionBlocks.map((_, index) =>
    trackSectionPixelSpan(s, index),
  )
  const sectionCenterSpans = sectionPixelSpans.map((span) => span + PLAT_H)
  const sectionPixelOffsets = sectionCenterSpans.reduce<number[]>(
    (offsets, span) => [...offsets, offsets[offsets.length - 1] + span],
    [0],
  )
  const lineHeight = sectionPixelOffsets[sections] + PLAT_H
  const height = lineHeight + DEPOT_H * 2

  // 每个闭塞使用固定高度；同一站间含多个闭塞时只增加份数，不拉伸单个闭塞。
  const stationY = (i: number) => DEPOT_H + sectionPixelOffsets[i] + PLAT_H / 2
  const posToY = (pos: number) => {
    const firstSection = km[1] - km[0]
    const lastSection = km[n - 1] - km[n - 2]
    if (!loop && pos < 0) {
      return stationY(0) + (pos / firstSection) * sectionCenterSpans[0]
    }
    if (!loop && pos > s.geo!.total) {
      return stationY(n - 1) +
        ((pos - s.geo!.total) / lastSection) * sectionCenterSpans[sections - 1]
    }
    if (loop && pos < 0) {
      const closingSection = s.geo!.total - km[n - 1]
      return stationY(0) + (pos / closingSection) * sectionCenterSpans[sections - 1]
    }
    if (loop && pos >= s.geo!.total) return stationY(0) + sectionPixelOffsets[sections]
    let i = n - 1
    for (let section = 0; section < sections; section++) {
      const end = section === n - 1 ? s.geo!.total : km[section + 1]
      if (pos < end) { i = section; break }
    }
    if (!loop && i >= n - 1) return stationY(n - 1)
    const start = km[i]
    const end = i === n - 1 ? s.geo!.total : km[i + 1]
    const nextY = i === n - 1
      ? stationY(0) + sectionPixelOffsets[sections]
      : stationY(i + 1)
    const count = s.geo!.sectionBlocks[i]
    const blockDistance = (end - start) / count
    const sectionDistance = Math.max(0, Math.min(end - start, pos - start))
    const blockIdx = Math.min(count - 1, Math.floor(sectionDistance / blockDistance))
    const blockFraction = Math.max(
      0,
      Math.min(1, (sectionDistance - blockIdx * blockDistance) / blockDistance),
    )
    const blockStartY = blockIdx === 0
      ? stationY(i)
      : stationY(i) + PLAT_H / 2 + blockIdx * SEG_H
    const blockEndY = blockIdx === count - 1
      ? nextY
      : stationY(i) + PLAT_H / 2 + (blockIdx + 1) * SEG_H
    return blockStartY + blockFraction * (blockEndY - blockStartY)
  }

  const trainPosToY = (t: TrainState) => {
    if (loop || t.depotMovement === null) return posToY(t.pos)
    const depotId = t.depotMovement === 'outbound'
      ? t.originDepot
      : (t.returnDepot ?? (t.dir === 0 ? 1 : 0))
    const depot = s.depots[depotId]
    const depotPos = depotId === 0 ? -DEPOT_APPROACH : s.geo!.total + DEPOT_APPROACH
    const depotY = depotId === 0 ? DEPOT_H / 2 : height - DEPOT_H / 2
    const stopPos = stationStopPosition(s, depot.stationIdx, t.dir)
    const stopY = posToY(stopPos)
    const span = stopPos - depotPos
    const progress = span === 0 ? 1 : Math.max(0, Math.min(1, (t.pos - depotPos) / span))
    return depotY + progress * (stopY - depotY)
  }

  const eventDef = (id: string) => EVENT_DEFS.find((def) => def.id === id)
  const activeEvents = s.events.filter((event) => !event.answered)
  const stationAlerts = new Set(
    activeEvents
      .filter((event) => eventDef(event.defId)?.kind === 'station' && event.target.stationIdx !== undefined)
      .map((event) => event.target.stationIdx!),
  )
  const sectionAlerts = new Set(
    activeEvents
      .filter((event) => eventDef(event.defId)?.kind === 'section' && event.target.sectionIdx !== undefined)
      .map((event) => event.target.sectionIdx!),
  )
  const trainAlerts = new Set(
    activeEvents
      .filter((event) => eventDef(event.defId)?.kind === 'train' && event.target.trainId)
      .map((event) => event.target.trainId!),
  )
  const hasLineAlert = activeEvents.some((event) => eventDef(event.defId)?.kind === 'line')

  const outgoingSection = (dir: 0 | 1, stationIdx: number) => {
    const idx = dir === 0 ? stationIdx : stationIdx - 1
    if (loop) return (idx + n) % n
    return idx >= 0 && idx < sections ? idx : null
  }
  const entryRed = (dir: 0 | 1, stationIdx: number) =>
    entrySignalAspect(s, stationIdx, dir) === 'red'
  const departureRed = (dir: 0 | 1, stationIdx: number) =>
    departureSignalAspect(s, stationIdx, dir) === 'red'
  const departureSignal = (dir: 0 | 1, stationIdx: number) =>
    s.signals.departures.find((signal) => signal.dir === dir && signal.stationIdx === stationIdx)
  const entrySignal = (dir: 0 | 1, stationIdx: number) =>
    s.signals.entries?.find((signal) => signal.dir === dir && signal.stationIdx === stationIdx)

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }
  const scheduleClose = () => {
    // 点击过的悬浮窗属于“固定”面板。尤其在移动端模拟器中，点击常会先触发
    // mouse 类型的 pointerleave；不能让那个遗留计时器把刚打开的面板关掉。
    if (isTouch || tip?.pinned) return
    cancelClose()
    closeTimer.current = window.setTimeout(() => setTip(null), 560)
  }
  const handlePointerLeave = (event: ReactPointerEvent) => {
    if (event.pointerType === 'mouse') scheduleClose()
  }
  const close = () => {
    cancelClose()
    setTip(null)
  }

  const openTip = (kind: Tip['kind'], id: string, el: HTMLElement, pinned = false) => {
    cancelClose()
    const r = el.getBoundingClientRect()
    setTip((current) =>
      current?.pinned && !pinned
        ? current
        : { kind, id, ax: r.left, ay: r.top, aw: r.width, ah: r.height, pinned },
    )
  }
  const clickTip = (kind: Tip['kind'], id: string, el: HTMLElement) => openTip(kind, id, el, true)

  const askConfirm = (title: string, desc: string, onOk: () => void) =>
    setConfirm({ title, desc, onOk })

  const openOverride = (target: TrainState) => {
    close()
    setOverrideDraft({
      trainId: target.id,
      speed: target.overrideSpeed,
      passSignals: target.overrideSignals,
    })
  }

  const selectedTrain = tip?.kind === 'train' ? s.trains.find((t) => t.id === tip.id) : null
  const train = selectedTrain && turnbackTrainVisibleOnTrack(selectedTrain) ? selectedTrain : null
  const overrideTrain = overrideDraft
    ? s.trains.find((candidate) => candidate.id === overrideDraft.trainId) ?? null
    : null
  const expressTrain = expressDraft
    ? s.trains.find((candidate) => candidate.id === expressDraft.trainId) ?? null
    : null
  const turnbackDraftTrain = turnbackDraft
    ? s.trains.find((candidate) => candidate.id === turnbackDraft) ?? null
    : null
  const stationIdx = tip?.kind === 'station' ? Number(tip.id) : -1
  const depotIdx = tip?.kind === 'depot' ? Number(tip.id) as DepotId : -1
  const depot = depotIdx === 0 || depotIdx === 1 ? s.depots[depotIdx] : null
  const signalParts = tip?.kind === 'signal' ? tip.id.split(':') : []
  const [signalTypeText, signalTargetText, signalBoundaryText] = signalParts
  const isBlockSignal = signalTypeText === 'block'
  const signalType = signalTypeText === 'entry' ? 'entry' : 'departure'
  const signalStationIdx = !isBlockSignal && signalTargetText !== undefined
    ? Number(signalTargetText)
    : -1
  const signalSectionIdx = isBlockSignal && signalTargetText !== undefined
    ? Number(signalTargetText)
    : -1
  const signalBoundaryIdx = isBlockSignal && signalBoundaryText !== undefined
    ? Number(signalBoundaryText)
    : -1
  const signalDirText = isBlockSignal ? signalParts[3] : signalParts[2]
  const signalDir = signalDirText === '0' ? 0 : signalDirText === '1' ? 1 : null
  const selectedSignal =
    signalDir === null
      ? null
      : isBlockSignal && signalSectionIdx >= 0 && signalBoundaryIdx >= 0
        ? blockSignal(s, signalSectionIdx, signalBoundaryIdx, signalDir)
        : signalStationIdx >= 0
          ? signalType === 'entry'
            ? entrySignal(signalDir, signalStationIdx)
            : departureSignal(signalDir, signalStationIdx)
          : null
  const signalIncident = selectedSignal && !isBlockSignal && signalType === 'departure' && signalDir !== null
    ? signalFailureAt(s, signalStationIdx, signalDir)
    : undefined
  const signalTurnbackLock = selectedSignal && !isBlockSignal && signalDir !== null
    ? turnbackSignalLockLabel(s, signalType, signalStationIdx, signalDir)
    : null
  const availableVehicles = (value: DepotState) =>
    value.ready.filter((vehicle) => (vehicle.readyAt ?? 0) <= s.time)
  const readyVehicles = depot ? availableVehicles(depot) : []
  const turnaroundVehicles = depot
    ? depot.ready.filter((vehicle) => (vehicle.readyAt ?? 0) > s.time)
    : []

  let tipX = 0
  let tipTop: number | null = null
  let tipBottom: number | null = null
  let bridgeTop = 0
  let bridgeHeight = 0
  if (tip) {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const TW = 292
    // 列车详情含操作区，按完整卡片高度避让，避免底部按钮落入裁切区域。
    const TH = tip.kind === 'train' ? 470 : tip.kind === 'depot' ? 420 : 340
    tipX = Math.max(6, Math.min(tip.ax + tip.aw / 2 - TW / 2, vw - TW - 6))
    const below = tip.ay + tip.ah + 2
    if (below + TH > vh - 8) {
      // 下方空间不足时改为底部对齐锚定在触发元素正上方，
      // 避免用固定 TH 反推 top 导致卡片越矮、离元素越远。
      tipBottom = vh - tip.ay + 2
      bridgeTop = tip.ay - 14
      bridgeHeight = tip.ah + 20
    } else {
      tipTop = below
      bridgeTop = tip.ay
      bridgeHeight = tip.ah + 20
    }
  }
  const tipBaseMaxH = tip?.kind === 'train' ? 470 : 430
  const tipMaxH = tip
    ? tipTop !== null
      ? Math.min(tipBaseMaxH, window.innerHeight - tipTop - 8)
      : Math.min(tipBaseMaxH, tip.ay - 10)
    : tipBaseMaxH
  const tipPosStyle =
    tipTop !== null
      ? { left: tipX, top: tipTop, maxHeight: tipMaxH }
      : { left: tipX, bottom: tipBottom ?? 0, maxHeight: tipMaxH }

  const load = (t: TrainState) => Math.min(100, (t.pax / t.cap) * 100)
  const loadColor = (p: number) => (p > 92 ? '#ff5d6c' : p > 70 ? '#ffd24d' : '#4cd97b')
  const stateLabel = (t: TrainState) => {
    if (t.emergencyStop) return t.speed > 0 ? '紧急制动中' : '紧急停车'
    return t.state === 'turnback'
      ? t.turnbackPhase === 'terminal' ? '终点站台换端'
        : t.turnbackPhase === 'stored' ? '存放线换端'
        : t.turnbackPhase === 'awaiting_out' ? '等待出线进路'
          : t.turnbackPhase === 'platform' ? '等待入线进路'
            : '折返进路运行'
      : t.depotMovement === 'outbound'
      ? '出库运行'
      : t.depotMovement === 'inbound'
        ? '入库运行'
        : t.state === 'run'
      ? t.hold === 'next'
        ? '待扣停运行'
        : t.overrideEnabled
          ? '超驰运行'
        : t.toDepot
          ? '回库运行'
          : t.scheduledShortTurn || t.servicePlan?.kind === 'short' || t.servicePlan?.kind === 'return'
            ? '区间运行'
            : '全程运行'
      : t.state === 'dwell'
        ? `停站 ${Math.max(0, Math.ceil(t.dwellT))}s`
        : '扣停中'
  }

  // 车况：有故障或待处置事件时显示具体原因。
  const trainCondition = (t: TrainState) => {
    if (t.emergencyStop) return t.speed > 0 ? '紧急制动中' : '紧急停车（待解除）'
    if (t.turnbackPhase === 'terminal') return '终点换端中'
    if (t.turnbackAt !== null) return t.turnbackPhase
      ? '中间折返中'
      : `${t.scheduledShortTurn ? '小交路' : '计划'}至${s.line!.stations[t.turnbackAt].name}折返`
    if (t.overrideEnabled) return '超驰控制'
    if (t.fault) return t.fault.label
    if (t.hold !== 'none') return '调度扣停'
    const ev = activeEvents.find(
      (e) => e.target.trainId === t.id && eventDef(e.defId)?.kind === 'train',
    )
    if (ev) return ev.title
    if (t.toDepot) return '回库中'
    if (t.expressStops) return '大站车'
    return '正常'
  }

  const expressWillSkip = (t: TrainState) =>
    !!t.expressStops && !t.expressStops.includes(t.nextStopIdx)

  const defaultExpressStops = () =>
    s.line!.stations
      .map((station, i) => ({ station, i }))
      .filter(({ station, i }) =>
        (!s.line!.loop && (i === 0 || i === n - 1)) || station.tr.length > 0,
      )
      .map(({ i }) => i)

  // 限速来源：运行计划、故障、线路（事件）限速、调度人工限速，取最小值即当前限速。
  const zoneLimitAtPos = (pos: number) => {
    let lim: number | null = null
    for (const z of s.slowZones) {
      if (pos >= z.a && pos <= z.b) lim = lim === null ? z.limit : Math.min(lim, z.limit)
    }
    return lim
  }
  const speedLimitInfo = (t: TrainState) => {
    const sources: { label: string; vmax: number }[] = []
    sources.push({ label: '方向运行速度', vmax: directionCruise(s, t.dir) })
    if (t.fault) sources.push({ label: t.fault.label, vmax: t.fault.vmax })
    const zl = zoneLimitAtPos(t.pos)
    if (zl !== null) sources.push({ label: '线路限速', vmax: zl })
    if (t.manualVmax !== null) sources.push({ label: '调度限速', vmax: t.manualVmax })
    const effective = Math.min(...sources.map((x) => x.vmax))
    return { sources, effective }
  }

  const trainBorderClass = (t: TrainState) => {
    if (t.emergencyStop) return 'emergency-stop'
    // 故障停车优先级最高；故障运行中的列车仍保留默认边框。
    if (t.fault && (t.state !== 'run' || t.speed <= 0)) return 'fault-stop'
    // 普通事件“乘客身体不适”会把列车在本站额外扣停。
    if (t.statusNote === '医疗救助停站') return 'event-stop'
    // 绿色保持现有的乘降停车示意，不把信号等待、清客回库等停留混成乘降。
    if (t.state === 'dwell' && t.dwellTotal > 0 && !t.toDepot) return 'boarding-stop'
    return ''
  }

  const trainDotClass = (t: TrainState) => {
    if (t.emergencyStop || t.toDepot) return 'depot'
    if (t.fault) return 'warn'
    return 'ok'
  }

  const directionName = (dir: Dir) => loop
    ? dir === 0 ? '内圈' : '外圈'
    : dir === 0 ? '下行' : '上行'

  const directionTravelLabel = (dir: Dir) =>
    loop
      ? dir === 0 ? '内圈 ↑' : '外圈 ↓'
      : dir === 0
      ? `下行 ↓ · 往${s.line!.stations[n - 1].name}`
      : `上行 ↑ · 往${s.line!.stations[0].name}`

  const trainDirLabel = (t: TrainState) => directionTravelLabel(t.dir)

  const turnbackCandidates = (t: TrainState) => s.turnbacks.filter((facility) => {
    if (s.trains.some((train) => train.id !== t.id && train.turnbackAt === facility.stationIdx)) return false
    if (loop) return facility.stationIdx !== t.stopIdx
    return t.dir === 0 ? facility.stationIdx > t.stopIdx : facility.stationIdx < t.stopIdx
  })

  const depotDirectionLabel = (depotId: DepotId) =>
    loop
      ? depotId === 0 ? '内圈 ↑' : '外圈 ↓'
      : depotId === 0
      ? `下行 ↓ 往${s.line!.stations[n - 1].name}`
      : `上行 ↑ 往${s.line!.stations[0].name}`

  const depotNextServiceLabel = (depot: DepotState) => {
    const dir: Dir = depot.id === 0 ? 0 : 1
    const target = defaultPeakTurnbackStation(s.line!, dir)
    const shortTurn = target !== null &&
      scheduledShortTurns(s, dir, effectiveDepotHeadwayMin(s, depot.id), s.clock) &&
      depot.nextDepartureShortTurn
    const destinationIdx = shortTurn ? target : dir === 0 ? n - 1 : 0
    return `${shortTurn ? '小交路' : '全程'}至${s.line!.stations[destinationIdx].name}`
  }

  const crowdLevel = (w: number, hub: boolean) => {
    const th = hub ? CROWD_HUB : CROWD_NORMAL
    return w > th * 1.3 ? 3 : w > th * 0.8 ? 2 : w > th * 0.4 ? 1 : 0
  }
  const lvlName = ['', '拥挤', '繁忙', '大客流']

  return (
    <div className="board-scroll" ref={boardRef}>
      <div className="board-head">
        {(s.line!.loop
          ? ([{ dir: 0, label: '↑ 内圈' }, { dir: 1, label: '外圈 ↓' }] as const)
          : ([
              { dir: 1, label: `↑ 上行 往${s.line!.stations[0].name}` },
              { dir: 0, label: `下行 往${s.line!.stations[n - 1].name} ↓` },
            ] as const)
        ).map(({ dir, label }) => (
          <button
            key={dir}
            type="button"
            className="dir-tag"
            onClick={() => setCruiseDir(dir)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="board" style={{ height }}>
        <div className="rail rail-d" style={{ top: DEPOT_H, height: lineHeight, background: s.line!.color }} />
        <div className="rail rail-u" style={{ top: DEPOT_H, height: lineHeight, background: s.line!.color }} />
        {hasLineAlert && (
          <>
            <div className="line-event-track line-event-d" style={{ top: DEPOT_H, height: lineHeight }} />
            <div className="line-event-track line-event-u" style={{ top: DEPOT_H, height: lineHeight }} />
          </>
        )}

        {s.depots.map((d) => (
          <button
            key={d.id}
            data-control={`depot:${d.id}`}
            className={`depot-node depot-${d.id === 0 ? 'top' : 'bottom'}`}
            style={{ top: d.id === 0 ? 5 : height - DEPOT_H + 5 }}
            onClick={(e) => {
              e.stopPropagation()
              clickTip('depot', String(d.id), e.currentTarget)
            }}
            onPointerEnter={isTouch ? undefined : (e) => openTip('depot', String(d.id), e.currentTarget)}
            onPointerLeave={handlePointerLeave}
          >
            <span>▰ {s.line!.stations[d.stationIdx].name}车库</span>
            <small>
              待命 {availableVehicles(d).length} · 整备 {d.ready.length - availableVehicles(d).length} · 检修 {d.repairs.length}
            </small>
          </button>
        ))}

        {/* 每个闭塞使用完全相同的可见区间高度，站台高度不再分摊进区间。 */}
        {Array.from({ length: sections }).flatMap((_, sectionIdx) =>
          Array.from({ length: s.geo!.sectionBlocks[sectionIdx] }, (__, blockIdx) => (
            <div
              key={`seg${sectionIdx}-${blockIdx}`}
              className="seg-zone"
              style={{
                top: stationY(sectionIdx) + PLAT_H / 2 + blockIdx * SEG_H,
                height: SEG_H,
              }}
            />
          )),
        )}

        {/* 相邻闭塞之间设置与车站信号共用控制逻辑和弹窗的双方向区间信号。 */}
        {Array.from({ length: sections }).flatMap((_, sectionIdx) => {
          const count = s.geo!.sectionBlocks[sectionIdx]
          const nextStationIdx = (sectionIdx + 1) % n
          return Array.from({ length: Math.max(0, count - 1) }, (__, boundaryIdx) => {
            const dir0Signal = blockSignal(s, sectionIdx, boundaryIdx, 0)!
            const dir1Signal = blockSignal(s, sectionIdx, boundaryIdx, 1)!
            const boundaryTop = stationY(sectionIdx) + PLAT_H / 2 + (boundaryIdx + 1) * SEG_H
            const sectionLabel = `${s.line!.stations[sectionIdx].name}—${s.line!.stations[nextStationIdx].name}`
            return (
              <div key={`block-signal-${sectionIdx}-${boundaryIdx}`} className="sig-stop">
                <button
                  type="button"
                  aria-label={`${sectionLabel}${directionName(0)}第${boundaryIdx + 1}区间信号`}
                  data-signal={`block:${sectionIdx}:${boundaryIdx}:0`}
                  title={`${sectionLabel} · ${directionName(0)}区间信号`}
                  className={`sig sig-u sig-block ${dir0Signal.aspect} ${dir0Signal.controlMode !== 'auto' ? 'manual' : ''}`}
                  style={{ top: boundaryTop }}
                  onClick={(event) => {
                    event.stopPropagation()
                    clickTip('signal', `block:${sectionIdx}:${boundaryIdx}:0`, event.currentTarget)
                  }}
                />
                <button
                  type="button"
                  aria-label={`${sectionLabel}${directionName(1)}第${count - boundaryIdx - 1}区间信号`}
                  data-signal={`block:${sectionIdx}:${boundaryIdx}:1`}
                  title={`${sectionLabel} · ${directionName(1)}区间信号`}
                  className={`sig sig-d sig-block ${dir1Signal.aspect} ${dir1Signal.controlMode !== 'auto' ? 'manual' : ''}`}
                  style={{ top: boundaryTop }}
                  onClick={(event) => {
                    event.stopPropagation()
                    clickTip('signal', `block:${sectionIdx}:${boundaryIdx}:1`, event.currentTarget)
                  }}
                />
              </div>
            )
          })
        })}

        {/* 信号/限速类事件贴合列车轨道区域（宽度略大于列车） */}
        {Array.from({ length: sections }).map((_, i) =>
          sectionAlerts.has(i) ? (
            <Fragment key={`alert${i}`}>
              <div
                className="lane-alert lane-alert-d"
                style={{
                  top: stationY(i) + PLAT_H / 2,
                  height: sectionPixelSpans[i],
                }}
              >
                <span>!</span>
              </div>
              <div
                className="lane-alert lane-alert-u"
                style={{
                  top: stationY(i) + PLAT_H / 2,
                  height: sectionPixelSpans[i],
                }}
              >
                <span>!</span>
              </div>
            </Fragment>
          ) : null,
        )}

        {/* 进站信号默认绿灯；出站信号默认红灯，仅在列车或调度请求并取得闭塞后开放。
             dir 0（下行↓）走右侧轨道，dir 1（上行↑）走左侧轨道。 */}
        {s.line!.stations.map((_, i) => {
          const hasDir0Exit = outgoingSection(0, i) !== null
          const hasDir0Entry = true
          const hasDir1Exit = outgoingSection(1, i) !== null
          const hasDir1Entry = true
          return (
            <div key={`sig${i}`} className="sig-stop">
              {hasDir0Entry && (
                <button
                  type="button"
                  aria-label={`${s.line!.stations[i].name}${directionName(0)}入站信号`}
                  data-signal={`entry:${i}:0`}
                  className={`sig sig-u sig-entry ${entryRed(0, i) ? 'red' : 'green'} ${entrySignal(0, i)?.controlMode && entrySignal(0, i)?.controlMode !== 'auto' ? 'manual' : ''}`}
                  style={{ top: stationY(i) - SIG_EDGE }}
                  onClick={(event) => {
                    event.stopPropagation()
                    clickTip('signal', `entry:${i}:0`, event.currentTarget)
                  }}
                />
              )}
              {hasDir0Exit && (
                <button
                  type="button"
                  aria-label={`${s.line!.stations[i].name}${directionName(0)}出站信号`}
                  data-signal={`departure:${i}:0`}
                  data-fault={!!signalFailureAt(s, i, 0)}
                  className={`sig sig-u sig-exit ${departureRed(0, i) ? 'red' : 'green'} ${departureSignal(0, i)?.controlMode && departureSignal(0, i)?.controlMode !== 'auto' ? 'manual' : ''}`}
                  style={{ top: stationY(i) + SIG_EDGE }}
                  onClick={(event) => {
                    event.stopPropagation()
                    clickTip('signal', `departure:${i}:0`, event.currentTarget)
                  }}
                />
              )}
              {hasDir1Entry && (
                <button
                  type="button"
                  aria-label={`${s.line!.stations[i].name}${directionName(1)}入站信号`}
                  data-signal={`entry:${i}:1`}
                  className={`sig sig-d sig-entry ${entryRed(1, i) ? 'red' : 'green'} ${entrySignal(1, i)?.controlMode && entrySignal(1, i)?.controlMode !== 'auto' ? 'manual' : ''}`}
                  style={{ top: stationY(i) + SIG_EDGE }}
                  onClick={(event) => {
                    event.stopPropagation()
                    clickTip('signal', `entry:${i}:1`, event.currentTarget)
                  }}
                />
              )}
              {hasDir1Exit && (
                <button
                  type="button"
                  aria-label={`${s.line!.stations[i].name}${directionName(1)}出站信号`}
                  data-signal={`departure:${i}:1`}
                  data-fault={!!signalFailureAt(s, i, 1)}
                  className={`sig sig-d sig-exit ${departureRed(1, i) ? 'red' : 'green'} ${departureSignal(1, i)?.controlMode && departureSignal(1, i)?.controlMode !== 'auto' ? 'manual' : ''}`}
                  style={{ top: stationY(i) - SIG_EDGE }}
                  onClick={(event) => {
                    event.stopPropagation()
                    clickTip('signal', `departure:${i}:1`, event.currentTarget)
                  }}
                />
              )}
            </div>
          )
        })}

        {s.line!.stations.map((st, i) => {
          const wait = s.stations[i].wait[0] + s.stations[i].wait[1]
          const lvl = crowdLevel(wait, st.tr.length >= HUB_TRANSFERS)
          const facility = turnbackFacility(s, i)
          const facilityTrain = facility ? turnbackTrain(s, facility) : null
          return (
            <div
              key={i}
              className="station-zone"
              data-control={`station:${i}`}
              style={{ top: stationY(i) - PLAT_H / 2, height: PLAT_H }}
              onClick={(e) => {
                e.stopPropagation()
                clickTip('station', String(i), e.currentTarget)
              }}
              onPointerEnter={
                isTouch ? undefined : (e) => openTip('station', String(i), e.currentTarget)
              }
              onPointerLeave={handlePointerLeave}
            >
              <div className="plat plat-d" />
              {stationAlerts.has(i) && <span className="event-marker station-event">!</span>}
              <div className="st-core">
                <span className="st-name">{st.name}</span>
                <span className="st-badges">
                  {facility && (
                    <span className={`turnback-badge ${facilityTrain ? 'active' : ''}`} title="具备中间折返、小交路或分段运营条件">
                      {facilityTrain ? `折#${facilityTrain.num}` : '折'}
                    </span>
                  )}
                  {st.tr.map((t, ti) => (
                    <span
                      key={ti}
                      className={`tr-badge ${t.out ? 'out' : ''}`}
                      style={t.out ? undefined : { background: useLineColor(t.line) }}
                    >
                      {t.line}
                    </span>
                  ))}
                </span>
                {lvl > 0 && (
                  <span className={`crowd l${lvl}`}>{lvl === 3 ? '大客流' : `${Math.round(wait)}人`}</span>
                )}
              </div>
              <div className="plat plat-u" />
            </div>
          )
        })}

        {s.slowZones.map((z, zi) => {
          const top = posToY(z.a)
          const h = Math.max(18, posToY(z.b) - top)
          return (
            <Fragment key={zi}>
              <div className="zone zone-d" style={{ top, height: h }}>
                <span>⚠ {z.reason}</span>
              </div>
              <div className="zone zone-u" style={{ top, height: h }}>
                <span>⚠ {z.reason}</span>
              </div>
            </Fragment>
          )
        })}

        {s.trains
          .filter(turnbackTrainVisibleOnTrack)
          .map((t) => {
            const p = load(t)
            return (
              <button
                key={t.id}
                className={`train-chip ${t.dir === 0 ? 'up' : 'down'} ${t.state} ${trainBorderClass(t)}${trainAlerts.has(t.id) ? ' event-alert' : ''}${t.skip || expressWillSkip(t) ? ' skipping' : ''}${t.toDepot ? ' depot' : ''}`}
                data-control={`train:${t.id}`}
                style={{
                  top:
                    trainPosToY(t) -
                    TRACK_TRAIN_PX / 2 +
                    (t.dir === 0 ? TRAIN_OFFSET : -TRAIN_OFFSET),
                  height: TRACK_TRAIN_PX,
                  left: t.dir === 0 ? undefined : 4,
                  right: t.dir === 0 ? 4 : undefined,
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  clickTip('train', t.id, e.currentTarget)
                }}
                onPointerEnter={
                  isTouch ? undefined : (e) => openTip('train', t.id, e.currentTarget)
                }
                onPointerLeave={handlePointerLeave}
              >
                <span className="t-top">
                  <b>#{t.num}</b>
                  <i className={`door ${doorState(s, t)}`}>{doorState(s, t) === 'open' ? '开' : '关'}</i>
                </span>
                {trainAlerts.has(t.id) && <span className="event-marker train-event">!</span>}
                <span className="t-mid">
                  <i className="t-load" style={{ width: `${p}%`, background: loadColor(p) }} />
                </span>
                <span className="t-bot">
                  <em className={t.manualVmax !== null ? 'speed-limited' : ''}>
                    {Math.round(t.speed * 3.6)}
                  </em>
                  <span className="t-status">
                    {t.overrideEnabled && <span className="override-mark" aria-label="超驰">!</span>}
                    <span className={`dot-st ${trainDotClass(t)}`} />
                  </span>
                </span>
              </button>
            )
          })}
      </div>

      {tip && !isTouch && (
        <div
          className="tip-hover-bridge"
          style={{ left: tipX, top: bridgeTop, height: bridgeHeight }}
          onPointerEnter={cancelClose}
          onPointerLeave={handlePointerLeave}
        />
      )}

      {tip?.kind === 'train' && train && (
        <div
          className="tip tip-train"
          style={tipPosStyle}
          onPointerEnter={cancelClose}
          onPointerLeave={handlePointerLeave}
          onPointerDown={(event) => {
            cancelClose()
            event.stopPropagation()
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <header>
              <span className="tnum-lg" style={{ background: s.line!.color }}>
                #{train.num}
            </span>
            <b>{train.num}号列车</b>
            <span className={`state-chip ${train.state}${train.fault ? ' fault' : ''}`}>
              {stateLabel(train)}
            </span>
            <button className="tip-x" onClick={close}>
              ✕
            </button>
          </header>
          <div className="tip-grid">
            <div>
              <span>方向</span>
              <b>{trainDirLabel(train)}</b>
            </div>
            <div>
              <span>终到</span>
              <b>
                {s.line!.stations[train.destinationIdx]?.name ?? '—'}
                {train.scheduledShortTurn ? '（小交路）' : ''}
              </b>
            </div>
            <div>
              <span>速度</span>
              <b className={train.manualVmax !== null ? 'speed-limited' : ''}>
                {Math.round(train.speed * 3.6)} km/h
                {train.manualVmax !== null && (
                  <small style={{ color: 'var(--amber)', marginLeft: 4 }}>
                    限{Math.round(train.manualVmax * 3.6)}
                  </small>
                )}
              </b>
            </div>
            <div>
              <span>载客</span>
              <b>
                {train.pax}/{train.cap}（{Math.round(load(train))}%）
              </b>
            </div>
            <div>
              <span>车门</span>
              <b>{doorState(s, train) === 'open' ? '开门中' : '已关门'}</b>
            </div>
            <div>
              <span>下一站</span>
              <b>
                {train.toDepot
                  ? `回${s.line!.stations[s.depots[train.returnDepot ?? (train.dir === 0 ? 1 : 0)].stationIdx].name}车库`
                  : train.state === 'held' && atCurrentStation(s, train)
                  ? `扣停于${s.line!.stations[train.stopIdx].name}`
                  : s.line!.stations[train.nextStopIdx].name}
                {train.skip || expressWillSkip(train) ? '（跳停）' : ''}
              </b>
            </div>
            <div>
              <span>发车时刻</span>
              <b>{fmtClock(train.departAt)}</b>
            </div>
            {train.servicePlan && <>
              <div><span>本班计划</span><b>第{train.servicePlan.trip}班 · {train.servicePlan.kind === 'short' ? '小交路' : train.servicePlan.kind === 'return' ? '折返接续' : '全程'}</b></div>
              <div><span>终到站</span><b>{s.line!.stations[train.destinationIdx].name}</b></div>
              <div><span>下一站计划到达</span><b>{plannedArrivalAt(train, train.nextStopIdx) === null ? '—' : fmtClock(plannedArrivalAt(train, train.nextStopIdx)!)}</b></div>
              <div><span>计划始发</span><b>{fmtClock(train.servicePlan.departureAt)}</b></div>
            </>}
            <div>
              <span>晚点</span>
              <b className={train.delayMin > 0 ? 'late' : ''}>
                {train.delayMin > 0 ? `晚点 ${train.delayMin.toFixed(1)}min` : '准点'}
              </b>
            </div>
            <div>
              <span>车况</span>
              <b>{trainCondition(train)}</b>
            </div>
          </div>
          <div className={`status-reason ${train.toDepot ? 'depot' : ''}`}>
            <span>当前状态原因</span>
            <b>{trainWaitingReason(s, train)}</b>
          </div>
          <div className="tip-actions">
            {train.emergencyStop ? (
              <button
                className={`btn ${train.speed > 0 ? 'danger' : 'warn'} btn-emergency`}
                disabled={train.speed > 0}
                onClick={() => dispatch({ type: 'releaseEmergencyStop', trainId: train.id })}
              >
                {train.speed > 0
                  ? `🛑 紧急制动中（${Math.round(train.speed * 3.6)} km/h）`
                  : '🔓 解除紧急停车'}
              </button>
            ) : (
              <button
                className="btn danger btn-emergency"
                disabled={train.state === 'turnback'}
                onClick={() => dispatch({ type: 'emergencyStop', trainId: train.id })}
              >
                🛑 紧急停车
              </button>
            )}
            {train.hold !== 'none' ? (
              <button
                className="btn on"
                onClick={() => dispatch({ type: 'release', trainId: train.id })}
              >
                ▶ 放行
              </button>
            ) : (
              <button
                className="btn"
                disabled={train.toDepot || train.state === 'turnback'}
                onClick={() => dispatch({ type: 'hold', trainId: train.id })}
              >
                ⏸ 扣车
              </button>
            )}
            <button
              className="btn"
              title="立即关门发车"
              disabled={train.state !== 'dwell' || train.toDepot || train.hold !== 'none' || train.emergencyStop || !!train.turnbackPhase}
              onClick={() => dispatch({ type: 'departNow', trainId: train.id })}
            >
              关门发车
            </button>
            {train.manualVmax !== null ? (
              <button
                className="btn on"
                onClick={() => dispatch({ type: 'unlimitSpeed', trainId: train.id })}
              >
                ↗ 解除限速
              </button>
            ) : (
              <button
                className="btn"
                disabled={train.toDepot || train.state === 'turnback'}
                onClick={() => setSpeedLimitTrain(train)}
              >
                ⏬ 限速
              </button>
            )}
            <button
              className={`btn ${train.overrideEnabled ? 'on' : ''}`}
              disabled={train.state === 'turnback'}
              onClick={() => openOverride(train)}
            >
              {train.overrideEnabled ? '⚠ 超驰控制' : '⚠ 超驰'}
            </button>
            <button
              className={`btn ${train.expressStops ? 'on' : ''}`}
              disabled={train.toDepot || train.state === 'turnback'}
              onClick={() => {
                close()
                setExpressDraft({
                  trainId: train.id,
                  stops: train.expressStops ?? defaultExpressStops(),
                })
              }}
            >
              {train.expressStops ? '◆ 大站车' : '◇ 特殊列车'}
            </button>
            {train.turnbackAt !== null ? (
              <button
                className="btn on"
                disabled={!!train.turnbackPhase && train.turnbackPhase !== 'platform'}
                onClick={() => dispatch({ type: 'cancelTurnbackPlan', trainId: train.id })}
              >
                ↩ 取消折返
              </button>
            ) : (
              <button
                className="btn"
                disabled={train.toDepot || train.state === 'turnback' || turnbackCandidates(train).length === 0}
                onClick={() => {
                  close()
                  setTurnbackDraft(train.id)
                }}
              >
                ↩ 中间折返
              </button>
            )}
            {train.skip ? (
              <button
                className="btn on"
                disabled={train.toDepot || train.state === 'turnback'}
                onClick={() => dispatch({ type: 'cancelSkip', trainId: train.id })}
              >
                取消跳停
              </button>
            ) : (
              <button
                className="btn"
                disabled={train.toDepot || train.state === 'turnback'}
                onClick={() =>
                  askConfirm(
                    `跳停 ${train.num}号列车`,
                    '该列车下一站将不停站、不上下客通过。',
                    () => dispatch({ type: 'skip', trainId: train.id }),
                  )
                }
              >
                ⏭ 跳停
              </button>
            )}
            <button
              className="btn"
              disabled={train.toDepot || train.emergencyStop || (train.state === 'turnback' && train.turnbackPhase !== 'terminal')}
              onClick={() =>
                askConfirm(
                    `收车 ${train.num}号列车`,
                    train.turnbackPhase === 'terminal'
                      ? '列车将在当前终点清客回库。'
                      : '列车将在下一站停车清客，再按当前方向空车回库；如带故障则转入车库检修。',
                  () => dispatch({ type: 'removeTrain', trainId: train.id }),
                )
              }
            >
              🚎 收车
            </button>
          </div>
          {train.fault && <div className="fault-note">⚠ {train.fault.label} · {train.fault.vmax === 0 ? '等待设备恢复或救援回库' : `设备限制 ${Math.round(train.fault.vmax * 3.6)}km/h`}</div>}
          {s.events.filter((event) => !event.answered && event.work && (
            event.target.trainId === train.id || event.work.controls.some((control) => control.kind === 'hold' && control.trainId === train.id) ||
            s.slowZones.some((zone) => zone.eventId === event.id && train.pos >= zone.a && train.pos <= zone.b)
          )).map((event) => <IncidentPanel key={event.id} s={s} event={event} dispatch={dispatch} />)}
        </div>
      )}

      {tip?.kind === 'station' && stationIdx >= 0 && (
        <div
          className="tip tip-station"
          style={tipPosStyle}
          onPointerEnter={cancelClose}
          onPointerLeave={handlePointerLeave}
          onPointerDown={(event) => {
            cancelClose()
            event.stopPropagation()
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <header>
            <b>{s.line!.stations[stationIdx].name}</b>
            <span className="st-badges">
              {isTurnbackStation(s.line!.id, s.line!.stations[stationIdx].name) && (
                <span className="turnback-badge" title="具备中间折返、小交路或分段运营条件">折</span>
              )}
              {s.line!.stations[stationIdx].tr.map((t, ti) => (
                <span
                  key={ti}
                  className={`tr-badge ${t.out ? 'out' : ''}`}
                  style={t.out ? undefined : { background: useLineColor(t.line) }}
                >
                  {t.line}
                </span>
              ))}
            </span>
            <button className="tip-x" onClick={close}>
              ✕
            </button>
          </header>
          {s.events.filter((event) => !event.answered && event.work && (
            event.target.stationIdx === stationIdx || event.target.sectionIdx === stationIdx ||
            (event.target.sectionIdx !== undefined && (event.target.sectionIdx + 1) % n === stationIdx)
          )).map((event) => <IncidentPanel key={event.id} s={s} event={event} dispatch={dispatch} />)}
          {turnbackFacility(s, stationIdx) && (
            (() => {
              const facility = turnbackFacility(s, stationIdx)!
              const activeTrain = turnbackTrain(s, facility)
              const phase = activeTrain?.turnbackPhase
              return <div className="turnback-panel">
                <b>小交路折返进路</b>
                <div className="turnback-modes">
                  {(['auto', 'manual'] as const).map((mode) => <button key={mode} className={`btn ${facility.controlMode === mode ? 'good' : ''}`}
                    onClick={() => dispatch({ type: 'setTurnbackMode', stationIdx, mode })}>{mode === 'auto' ? '自动办理' : '人工办理'}</button>)}
                </div>
                <div className="turnback-track" aria-label="折返存放线闭塞">
                  <span className={`turnback-block ${facility.sidingBlock.occupiedBy ? 'occupied' : facility.sidingBlock.reservedBy ? 'reserved' : ''}`}>
                    存放线闭塞 · {facility.sidingBlock.occupiedBy
                      ? `#${activeTrain?.num ?? '—'}占用`
                      : facility.sidingBlock.reservedBy ? '已预留' : '空闲'}
                  </span>
                  <span className={`turnback-route ${facility.route ? 'locked' : ''}`}>
                    道岔 · {facility.route
                      ? `${facility.route.kind === 'to_siding' ? '正线→存放线' : `存放线→${directionName(facility.route.dir)}`}进路锁闭`
                      : '定位，无进路'}
                  </span>
                </div>
                {activeTrain && <p>#{activeTrain.num} · {activeTrain.statusNote}</p>}
                {activeTrain && <p className="turnback-waiting">{turnbackWaitingReason(s, facility)}{activeTrain.servicePlan && activeTrain.turnbackPhase !== 'platform' ? ` · 计划${fmtClock(activeTrain.servicePlan.departureAt)}发车` : ''}</p>}
                {(phase === 'platform' || phase === 'awaiting_out') && (
                  <>
                    <button
                      className="btn good turnback-route-btn"
                      disabled={!canOperateTurnbackRoute(s, stationIdx)}
                      onClick={() => dispatch({ type: 'operateTurnbackRoute', stationIdx })}
                    >
                      {phase === 'platform'
                        ? '办理正线至存放线进路'
                        : `办理存放线至${directionName(activeTrain!.dir)}正线进路`}
                    </button>
                    {phase === 'platform' && (
                      <button
                        className="btn turnback-route-btn"
                        onClick={() => dispatch({ type: 'cancelTurnbackPlan', trainId: activeTrain!.id })}
                      >
                        取消折返，恢复正线运行
                      </button>
                    )}
                  </>
                )}
                <small>进路建立后，道岔区两端相关信号自动闭塞；同一时刻只允许一条冲突进路。</small>
              </div>
            })()
          )}
          <div className="wait-grid">
            {([0, 1] as const).map((d) => {
              const w = s.stations[stationIdx].wait[d]
              const hub = s.line!.stations[stationIdx].tr.length >= HUB_TRANSFERS
              const lvl = crowdLevel(w, hub)
              const th = hub ? CROWD_HUB : CROWD_NORMAL
              const gap =
                s.stations[stationIdx].lastArrival[d] > 0
                  ? (((s.time - s.stations[stationIdx].lastArrival[d]) / 60) * TIME_SCALE).toFixed(1)
                  : '—'
              return (
                <div key={d} className={`wait-row ${lvl >= 3 ? 'hot' : ''}`}>
                  <div className="wait-head">
                    <span>
                      {directionTravelLabel(d)}
                    </span>
                    <b>{Math.round(w)} 人</b>
                  </div>
                  <i className="waitbar">
                    <em style={{ width: `${Math.min(100, (w / th) * 100)}%` }} />
                  </i>
                  <small>{lvlName[lvl]} · 距上趟到站 {gap}min</small>
                </div>
              )
            })}
          </div>
          <div className="station-service-plan">
            {([0, 1] as const).filter((dir) => loop || (dir === 0 ? stationIdx < n - 1 : stationIdx > 0)).map((dir) => {
              const upcoming = stationUpcomingTrains(s, stationIdx, dir)
              const actual = s.stations[stationIdx].lastHeadway[dir]
              const target = upcoming[0]?.train.servicePlan?.headways[stationIdx] ?? sectionHeadwayMin(s, stationIdx, dir)
              return <div key={dir}>
                <b>{directionName(dir)} · 班次目标{target.toFixed(1)}分钟</b>
                <small>实际间隔 {actual === null ? '尚无两班记录' : `${actual.toFixed(1)}分钟`} · 候车{Math.round(s.stations[stationIdx].wait[dir])}人</small>
                {upcoming.length ? upcoming.map(({ train: next, plannedAt, estimatedAt }) => <p key={next.id}>
                  <span>#{next.num} → {s.line!.stations[next.destinationIdx].name}</span>
                  <span>{estimatedAt === null ? '等待调度放行' : `预计${fmtClock(estimatedAt)}`}<small>计划{fmtClock(plannedAt)}</small></span>
                </p>) : <small>暂无在线班次，等待终点接续或车库补车</small>}
              </div>
            })}
          </div>
          {(s.stations[stationIdx].flowLimitUntil > s.time ||
            s.stations[stationIdx].skipUntil > s.time ||
            s.stations[stationIdx].medStopUntil > s.time) && (
            <div className="tip-flags">
              {s.stations[stationIdx].flowLimitUntil > s.time && <span>⛔ 站外限流中</span>}
              {s.stations[stationIdx].skipUntil > s.time && <span>⏭ 部分列车跳停</span>}
              {s.stations[stationIdx].medStopUntil > s.time && <span>🚑 医疗待援</span>}
            </div>
          )}
        </div>
      )}

      {tip?.kind === 'depot' && depot && depotIdx >= 0 && (
        <div
          className="tip tip-depot"
          style={tipPosStyle}
          onPointerEnter={cancelClose}
          onPointerLeave={handlePointerLeave}
          onPointerDown={(event) => {
            cancelClose()
            event.stopPropagation()
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <header>
            <span className="depot-icon">▰</span>
            <b>{s.line!.stations[depot.stationIdx].name}车库</b>
            <button className="tip-x" onClick={close}>
              ✕
            </button>
          </header>
          <div className="tip-grid depot-grid">
            <div>
              <span>接驳端站</span>
              <b>{s.line!.stations[depot.stationIdx].name}</b>
            </div>
            <div>
              <span>发车方向</span>
              <b>{depotDirectionLabel(depot.id)}</b>
            </div>
            <div>
              <span>待命车辆</span>
              <b>{readyVehicles.length} 列</b>
            </div>
            <div>
              <span>下次计划</span>
              <b>
                {depot.nextDispatchAt > 0
                  ? `${fmtClock(toClock(s, depot.nextDispatchAt))} · ${depotNextServiceLabel(depot)}`
                  : '计划结束'}
              </b>
            </div>
          </div>
          <div className="depot-strategy">
            <p className="depot-plan-status">{depotWaitingReason(s, depot.id)}</p>
            <span>自动发车策略 · {depotServiceHeadwayMin(s, depot.id).toFixed(1)}分钟</span>
            <div>
              {([
                ['default', '默认'],
                ['offpeak', '平峰'],
                ['peak', '高峰'],
                ['continuous', '不间断'],
              ] as const).map(([strategy, label]) => (
                <button
                  key={strategy}
                  className={(depot.dispatchStrategy ?? s.headwayStrategy) === strategy ? 'on' : ''}
                  onClick={() => dispatch({ type: 'setDepotHeadwayStrategy', depotId: depot.id, strategy })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="depot-vehicles">
            <span>车辆状态</span>
            {readyVehicles.length > 0 ? (
              <p>待命：{readyVehicles.slice(0, 7).map((v) => `#${v.num}`).join('、')}{readyVehicles.length > 7 ? '…' : ''}</p>
            ) : (
              <p>待命：暂无可用车辆</p>
            )}
            {turnaroundVehicles.length > 0 && (
              <p>
                整备：{turnaroundVehicles.slice(0, 4).map((v) => `#${v.num} 至 ${fmtClock(toClock(s, v.readyAt!))}`).join('、')}
              </p>
            )}
            {depot.repairs.length > 0 && (
              <ul>
                {depot.repairs.slice(0, 3).map((v) => (
                  <li key={`${v.num}-${v.readyAt}`}>
                    #{v.num} · {v.repairLabel ?? '检修'} · 预计 {fmtClock(toClock(s, v.readyAt ?? s.time))} 完成
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            className="btn good depot-dispatch"
            disabled={s.clock > s.endAt || entrySignalAspect(s, depot.stationIdx, depot.id === 0 ? 0 : 1) === 'red'}
            onClick={() => dispatch({ type: 'dispatchDepot', depotId: depot.id })}
          >
            ▶ 从此车库手动发车
          </button>
        </div>
      )}

      {tip?.kind === 'signal' && selectedSignal && signalDir !== null && (
        <div
          className="tip tip-signal"
          style={tipPosStyle}
          onPointerEnter={cancelClose}
          onPointerLeave={handlePointerLeave}
          onPointerDown={(event) => {
            cancelClose()
            event.stopPropagation()
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <header>
            <span className={`signal-aspect ${selectedSignal.aspect}`} />
            <b>
              {isBlockSignal
                ? `${s.line!.stations[signalSectionIdx].name}—${s.line!.stations[(signalSectionIdx + 1) % n].name}${directionName(signalDir)}第${signalDir === 0 ? signalBoundaryIdx + 1 : s.geo!.sectionBlocks[signalSectionIdx] - signalBoundaryIdx - 1}区间信号`
                : `${s.line!.stations[signalStationIdx].name}${directionName(signalDir)}${signalType === 'entry' ? '入站' : '出站'}信号`}
            </b>
            <button className="tip-x" onClick={close}>✕</button>
          </header>
          <div className="tip-grid">
            <div>
              <span>当前灯色</span>
              <b>{selectedSignal.aspect === 'green' ? '绿灯' : '红灯'}</b>
            </div>
            <div>
              <span>控制方式</span>
              <b>{!selectedSignal.controlMode || selectedSignal.controlMode === 'auto' ? '自动' : selectedSignal.controlMode === 'once' ? '开放一次' : selectedSignal.controlMode === 'open' ? '常开' : '常闭'}</b>
            </div>
          </div>
          <div className="signal-control-options">
            {([
              ['auto', '自动'],
              ['once', '开放一次'],
              ['open', '常开'],
              ['closed', '常闭'],
            ] as [SignalControlMode, string][]).map(([mode, label]) => (
              <button
                key={mode}
                className={`btn ${selectedSignal.controlMode === mode ? 'good' : ''}`}
                onClick={() => dispatch(isBlockSignal
                  ? {
                      type: 'setBlockSignalMode',
                      sectionIdx: signalSectionIdx,
                      boundaryIdx: signalBoundaryIdx,
                      dir: signalDir,
                      mode,
                    }
                  : {
                      type: 'setSignalMode',
                      signalType,
                      stationIdx: signalStationIdx,
                      dir: signalDir,
                      mode,
                    })}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="status-reason"><span>通行状态原因</span><b>{signalRestrictionReason(s, isBlockSignal ? 'block' : signalType, isBlockSignal ? signalSectionIdx : signalStationIdx, signalDir, signalBoundaryIdx)}</b></div>
          {signalTurnbackLock && <p className="signal-interlock-note">🔒 {signalTurnbackLock}，人工开放不会解除联锁。</p>}
          {signalIncident?.signalFailure ? (
            <div className="incident-progress" role="status">
              <b>{signalFailureStatus(s, signalIncident)}</b>
              <p>已人工放行 {signalIncident.signalFailure.manualReleases} 列</p>
              {signalIncident.signalFailure.repairAt === null ? (
                <button className="btn good" onClick={() => dispatch({ type: 'requestSignalRepair', eventId: signalIncident.id })}>联系信号工抢修</button>
              ) : !signalRepairComplete(s, signalIncident) && (
                <p>距修复 {fmtCountdown((signalIncident.signalFailure.repairAt - s.time) * TIME_SCALE)}（游戏时间）</p>
              )}
              <p>先联系抢修，再用“开放一次”逐列发车；修复后选择“自动”完成处置。操作期间线路继续运行。</p>
            </div>
          ) : <p className="signal-control-note">开放一次与常开均为人工授权，不检查闭塞占用。开放一次通过一列后自动收回，可随时切换控制方式。</p>}
          {!isBlockSignal && s.events.filter((event) => !event.answered && event.work?.controls.some((control) =>
            control.kind === 'signal' && control.stationIdx === signalStationIdx && control.dir === signalDir && control.signalType === signalType,
          )).map((event) => <IncidentPanel key={event.id} s={s} event={event} dispatch={dispatch}
            controlIndexes={event.work!.controls.flatMap((control, index) =>
              control.kind === 'signal' && control.stationIdx === signalStationIdx && control.dir === signalDir && control.signalType === signalType ? [index] : [])} />)}
        </div>
      )}

      {isTouch && tip && <div className="tip-mask" onClick={close} />}

      {confirm && (
        <div className="confirm-mask" onClick={() => setConfirm(null)}>
          <div className="confirm-card" onClick={(e) => e.stopPropagation()}>
            <b>{confirm.title}</b>
            <p>{confirm.desc}</p>
            <div className="confirm-actions">
              <button className="btn" onClick={() => setConfirm(null)}>
                取消
              </button>
              <button
                className="btn danger"
                onClick={() => {
                  confirm.onOk()
                  setConfirm(null)
                }}
              >
                确认
              </button>
            </div>
          </div>
        </div>
      )}

      {turnbackDraftTrain && (
        <div className="confirm-mask" onClick={() => setTurnbackDraft(null)}>
          <div className="confirm-card turnback-plan-card" onClick={(event) => event.stopPropagation()}>
            <b>{turnbackDraftTrain.num}号列车 · 选择中间折返点</b>
            <p>列车到站清客后会停在正线站台。请打开该站面板，依次人工办理入存放线和反向出线进路。</p>
            <div className="turnback-station-options">
              {turnbackCandidates(turnbackDraftTrain).map((facility) => (
                <button
                  key={facility.stationIdx}
                  className="turnback-station-option"
                  onClick={() => {
                    dispatch({
                      type: 'setTurnbackPlan',
                      trainId: turnbackDraftTrain.id,
                      stationIdx: facility.stationIdx,
                    })
                    setTurnbackDraft(null)
                  }}
                >
                  <b>{s.line!.stations[facility.stationIdx].name}</b>
                  <span>存放线空闲 · 可办理</span>
                </button>
              ))}
            </div>
            <div className="confirm-actions single">
              <button className="btn" onClick={() => setTurnbackDraft(null)}>取消</button>
            </div>
          </div>
        </div>
      )}

      {overrideDraft && overrideTrain && (
        <div className="confirm-mask" onClick={() => setOverrideDraft(null)}>
          <div className="confirm-card override-card" onClick={(e) => e.stopPropagation()}>
            <b>{overrideTrain.num}号列车 · 超驰控制</b>
            <p>超驰将单独采用下方目标速度，不受线路、事件和人工限速约束。</p>
            <div className="override-current">
              <span>目标速度</span>
              <b>{Math.round(overrideDraft.speed * 3.6)} km/h</b>
              <span className={overrideDraft.passSignals ? 'signal-bypass' : ''}>
                {overrideDraft.passSignals ? '允许越过红灯' : '仍遵循信号'}
              </span>
            </div>
            <div className="override-section">
              <span>单独设置速度</span>
              <div className="override-speed-options">
                {[20, 40, 60, 80, 100, 120].map((k) => (
                  <button
                    key={k}
                    className={`btn ${Math.round(overrideDraft.speed * 3.6) === k ? 'good' : ''}`}
                    onClick={() => setOverrideDraft({ ...overrideDraft, speed: k / 3.6 })}
                  >
                    {k} km/h
                  </button>
                ))}
              </div>
            </div>
            <div className="override-section">
              <span>通过信号要求</span>
              <div className="override-signal-options">
                <button
                  className={`btn ${!overrideDraft.passSignals ? 'good' : ''}`}
                  onClick={() => setOverrideDraft({ ...overrideDraft, passSignals: false })}
                >
                  遵循信号
                </button>
                <button
                  className={`btn ${overrideDraft.passSignals ? 'danger' : ''}`}
                  onClick={() => setOverrideDraft({ ...overrideDraft, passSignals: true })}
                >
                  允许越过红灯
                </button>
              </div>
            </div>
            <p className="override-warning">越过红灯会解除闭塞保护，可能造成列车冲突。</p>
            <div className="confirm-actions">
              {overrideTrain.overrideEnabled ? (
                <button
                  className="btn"
                  onClick={() => {
                    dispatch({ type: 'setOverride', trainId: overrideTrain.id, enabled: false })
                    setOverrideDraft(null)
                  }}
                >
                  退出超驰
                </button>
              ) : (
                <button className="btn" onClick={() => setOverrideDraft(null)}>
                  取消
                </button>
              )}
              <button
                className="btn danger"
                onClick={() => {
                  dispatch({
                    type: 'setOverride',
                    trainId: overrideTrain.id,
                    enabled: true,
                    speed: overrideDraft.speed,
                    passSignals: overrideDraft.passSignals,
                  })
                  setOverrideDraft(null)
                }}
              >
                {overrideTrain.overrideEnabled ? '更新控制' : '启用超驰'}
              </button>
            </div>
          </div>
        </div>
      )}

      {expressDraft && expressTrain && (
        <div className="confirm-mask" onClick={() => setExpressDraft(null)}>
          <div className="confirm-card express-card" onClick={(e) => e.stopPropagation()}>
            <b>{expressTrain.num}号列车 · 大站车停靠设置</b>
            <p>选择停靠站点，未选择的中间站将自动跳停。非环线两端站固定停靠。</p>
            <div className="express-stations">
              {s.line!.stations.map((station, i) => {
                const mandatory = !s.line!.loop && (i === 0 || i === n - 1)
                const selected = mandatory || expressDraft.stops.includes(i)
                return (
                  <button
                    key={station.name}
                    className={`express-station ${selected ? 'on' : ''}`}
                    disabled={mandatory}
                    onClick={() => setExpressDraft({
                      ...expressDraft,
                      stops: selected
                        ? expressDraft.stops.filter((stationIdx) => stationIdx !== i)
                        : [...expressDraft.stops, i],
                    })}
                  >
                    {station.name}
                  </button>
                )
              })}
            </div>
            <div className="confirm-actions">
              {expressTrain.expressStops ? (
                <button
                  className="btn"
                  onClick={() => {
                    dispatch({ type: 'setExpressStops', trainId: expressTrain.id, stationIdxs: null })
                    setExpressDraft(null)
                  }}
                >
                  取消大站车
                </button>
              ) : (
                <button className="btn" onClick={() => setExpressDraft(null)}>取消</button>
              )}
              <button
                className="btn on"
                disabled={expressDraft.stops.length === 0}
                onClick={() => {
                  dispatch({
                    type: 'setExpressStops',
                    trainId: expressTrain.id,
                    stationIdxs: expressDraft.stops,
                  })
                  setExpressDraft(null)
                }}
              >
                应用停靠站
              </button>
            </div>
          </div>
        </div>
      )}

      {cruiseDir !== null && (() => {
        const defaultKmh = Math.round(s.line!.cruise * 3.6)
        const currentKmh = Math.round(directionCruise(s, cruiseDir) * 3.6)
        const speeds = [...new Set([...DIR_CRUISE_KMH, defaultKmh])].sort((a, b) => a - b)
        return (
          <div className="modal-mask" onClick={() => setCruiseDir(null)}>
            <div className="modal cruise-modal" onClick={(event) => event.stopPropagation()}>
              <div className="modal-head">
                <h3>{directionName(cruiseDir)}运行速度</h3>
                <button className="evlog-close" type="button" onClick={() => setCruiseDir(null)}>关闭</button>
              </div>
              <p className="cruise-current">
                当前 {currentKmh} km/h{s.dirCruise[cruiseDir] === null ? '，使用线路默认速度' : ''}
              </p>
              <div className="dir-cruise-options" role="group" aria-label={`${directionName(cruiseDir)}运行速度`}>
                {speeds.map((kmh) => (
                  <button
                    key={kmh}
                    type="button"
                    className={currentKmh === kmh ? 'on' : ''}
                    onClick={() => dispatch({
                      type: 'setDirCruise',
                      dir: cruiseDir,
                      vmax: kmh === defaultKmh ? null : kmh / 3.6,
                    })}
                  >
                    {kmh === defaultKmh ? `${kmh} 默认` : `${kmh}`}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )
      })()}

      {speedLimitTrain && (
        <div className="confirm-mask" onClick={() => setSpeedLimitTrain(null)}>
          <div className="confirm-card" onClick={(e) => e.stopPropagation()}>
            <b>{speedLimitTrain.num}号列车 · 限速设置</b>
            {(() => {
              const info = speedLimitInfo(speedLimitTrain)
              return (
                <div className="speed-limit-current">
                  <p>
                    当前限速{' '}
                    <b style={{ color: 'var(--amber)' }}>{Math.round(info.effective * 3.6)} km/h</b>
                  </p>
                  <ul>
                    {info.sources.map((x, i) => (
                      <li key={i} className={x.vmax <= info.effective + 0.01 ? 'on' : ''}>
                        {x.label}：{Math.round(x.vmax * 3.6)} km/h
                      </li>
                    ))}
                  </ul>
                </div>
              )
            })()}
            <div className="speed-limit-options">
              {[20, 30, 40, 50, 60].map((k) => (
                <button
                  key={k}
                  className="btn"
                  onClick={() => {
                    dispatch({ type: 'limitSpeed', trainId: speedLimitTrain.id, vmax: k / 3.6 })
                    setSpeedLimitTrain(null)
                  }}
                >
                  {k} km/h
                </button>
              ))}
              {speedLimitTrain.manualVmax !== null && (
                <button
                  className="btn good"
                  onClick={() => {
                    dispatch({ type: 'unlimitSpeed', trainId: speedLimitTrain.id })
                    setSpeedLimitTrain(null)
                  }}
                >
                  解除限速
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
