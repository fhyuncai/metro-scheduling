import type { LineDef } from './data'

export type Dir = 0 | 1
export type DepotId = 0 | 1

export type TrainStateKind = 'run' | 'dwell' | 'held' | 'turnback' | 'out'
export type DepotMovement = 'outbound' | 'inbound' | null
export type TurnbackPhase = 'terminal' | 'platform' | 'entering' | 'stored' | 'awaiting_out' | 'exiting' | null

export interface TrainServicePlan {
  trip: number
  kind: 'full' | 'short' | 'return' | 'loop'
  originIdx: number
  destinationIdx: number
  dir: Dir
  departureAt: number
  arrivals: (number | null)[]
  headways: number[]
  loopArrivalAt: number | null
  started: boolean
}

export interface DispatchTask {
  key: string
  kind: 'station' | 'train' | 'depot'
  id: string
  title: string
  detail: string
  status: '可办理' | '执行中' | '等待中'
  priority: number
}

export type FaultKind =
  | 'door'
  | 'breakdown'
  | 'power'
  | 'derail_risk'
  | 'medical'

export interface Fault {
  eventId?: string
  kind: FaultKind
  label: string
  vmax: number
  dwellMult: number
  clearAtNext?: boolean
  until?: number
}

export interface TrainState {
  id: string
  num: number
  dir: Dir
  originDepot: DepotId
  pos: number
  speed: number
  state: TrainStateKind
  dwellT: number
  dwellTotal: number
  doorsOpenWhileWaiting?: boolean
  pax: number
  cap: number
  skip: boolean
  expressStops: number[] | null
  fault: Fault | null
  stopIdx: number
  nextStopIdx: number
  depotMovement: DepotMovement
  toDepot: boolean
  returnDepot: DepotId | null
  returnCleared: boolean
  returnReason: 'manual' | 'fault' | 'service' | null
  statusNote: string
  hold: 'none' | 'next' | 'now'
  heldUntil: number
  emergencyStop: boolean
  emergencyPassedSignals?: string[]
  departAt: number
  lastArrival: number
  boardingCredit: number
  lastBoard: number
  lastAlight: number
  delayMin: number
  manualVmax: number | null
  overrideEnabled: boolean
  overrideSpeed: number
  overrideSignals: boolean
  medicalStop: boolean
  servicePending?: boolean
  turnbackAt: number | null
  turnbackPhase: TurnbackPhase
  turnbackReadyAt: number
  destinationIdx: number
  scheduledShortTurn: boolean
  shortTurnCycleTarget?: number | null
  plannedCycle?: boolean
  servicePlan: TrainServicePlan | null
}

export interface StationState {
  wait: [number, number]
  // 当前候车队列累计等待的人·分钟，上车时按队列平均值结算。
  queuedWaitMinutes: [number, number]
  boardTotal: number
  waitTotal: number
  lastArrival: [number, number]
  lastPlannedArrival: [number, number]
  lastHeadway: [number | null, number | null]
  flowLimitUntil: number
  skipUntil: number
  medStopUntil: number
}

export interface SlowZone {
  eventId?: string
  a: number
  b: number
  limit: number
  reason: string
  until: number
}

export interface LogEntry {
  time: number
  text: string
  kind: 'info' | 'warn' | 'danger' | 'ok'
}

export interface EventDefOption {
  label: string
  hint: string
  apply: (s: GameState, e: GameEvent) => void
  riskText?: string
  riskP?: number
  riskApply?: (s: GameState, e: GameEvent) => void
}

export type EventLevel = 'major' | 'minor'

export interface EventDef {
  id: string
  title: string
  kind: 'train' | 'section' | 'station' | 'line'
  // major：需要调度处置（默认）；minor：仅通报，自动恢复，无需操作。
  level?: EventLevel
  severity: 'warn' | 'danger' | 'critical'
  timeoutMin: number
  timeoutPenalty: number
  weight: (s: GameState) => number
  pickTarget: (s: GameState) => EventTarget | null
  makeDesc: (t: EventTarget, s: GameState) => string
  options: EventDefOption[]
  workMinutes?: [number, number]
  // minor 事件自动生效的处理逻辑。
  autoApply?: (s: GameState, e: GameEvent) => void
}

export interface EventRecord {
  id: string
  defId: string
  title: string
  desc: string
  level: EventLevel
  label: string
  time: number
  outcome: string
}

export interface EventTarget {
  trainId?: string
  stationIdx?: number
  sectionIdx?: number
  dir?: Dir
}

export interface SignalFailure {
  repairAt: number | null
  manualReleases: number
  overdue: boolean
  repairNotified: boolean
  durationSeconds?: number
}

export type IncidentControl = (
  | { kind: 'signal'; signalType: 'entry' | 'departure'; stationIdx: number; dir: Dir; previous: SignalControlMode }
  | { kind: 'hold'; trainId: string; previous: 'none' | 'next' | 'now'; previousUntil: number }
  | { kind: 'zone'; sectionIdx: number }
  | { kind: 'skip'; stationIdx: number; previousUntil: number }
) & { cancelled?: boolean }

export interface IncidentWork {
  stage: 'awaiting' | 'working' | 'ready'
  durationSeconds: number
  readyAt: number | null
  overdue: boolean
  controls: IncidentControl[]
}

export interface GameEvent {
  id: string
  defId: string
  title: string
  desc: string
  target: EventTarget
  timeoutAt: number
  answered: boolean
  level: EventLevel
  signalFailure?: SignalFailure
  work?: IncidentWork
}

export interface ScenarioDef {
  id: string
  name: string
  icon: string
  desc: string
  startHour: number
}

export interface LineGeometry {
  km: number[]
  total: number
  blockCount: number
  sectionBlocks: number[]
}

export type SignalAspect = 'red' | 'green'
export type SignalRequestReason = 'departure' | 'pass' | 'dispatch'
export type SignalControlMode = 'auto' | 'once' | 'open' | 'closed'

export type SignalRef =
  | { type: 'entry'; stationIdx: number; dir: Dir }
  | { type: 'departure'; stationIdx: number; dir: Dir }
  | { type: 'block'; sectionIdx: number; boundaryIdx: number; dir: Dir }

// 发车间隔策略：默认按场景时刻表；平峰/高峰/不间断为固定间隔覆盖。
export type HeadwayStrategy = 'default' | 'offpeak' | 'peak' | 'continuous'

export interface SignalBlockState {
  index: number
  start: number
  end: number
  occupiedBy: string | null
  reservedBy: string | null
}

export interface DepartureSignalState {
  stationIdx: number
  dir: Dir
  aspect: SignalAspect
  controlMode: SignalControlMode
  requestedBy: string | null
  reason: SignalRequestReason | null
}

export interface EntrySignalState {
  stationIdx: number
  dir: Dir
  aspect: SignalAspect
  controlMode: SignalControlMode
  onceFor: string | null
}

export interface BlockSignalState {
  sectionIdx: number
  boundaryIdx: number
  protectedBlockIdx: number
  dir: Dir
  aspect: SignalAspect
  controlMode: SignalControlMode
  onceFor: string | null
}

export interface SignalSystemState {
  blocks: [SignalBlockState[], SignalBlockState[]]
  departures: DepartureSignalState[]
  entries: EntrySignalState[]
  blockSignals: BlockSignalState[]
}

export type TurnbackRouteKind = 'to_siding' | 'to_mainline'

export interface TurnbackFacilityState {
  stationIdx: number
  controlMode: 'auto' | 'manual'
  sidingBlock: {
    occupiedBy: string | null
    reservedBy: string | null
  }
  route: {
    kind: TurnbackRouteKind
    trainId: string
    dir: Dir
    releaseAt: number
  } | null
}

export interface StatsState {
  arrivals: number
  punctual: number
  satisfaction: number
  safety: number
  effSum: number
  effCount: number
  nearMiss: number
  resolved: number
  missed: number
  boardTotal: number
  waitTotal: number
}

export interface FleetState {
  active: number
  spare: number
  max: number
}

export interface DepotVehicle {
  num: number
  repairLabel?: string
  readyAt?: number
  plannedCycle?: boolean
}

export interface DepotDispatchPlan {
  vehicleIndex: number
  target: number | null
  planned: boolean
  useScheduledTurnback: boolean
  forceNextShort: boolean
}

export interface DepotState {
  id: DepotId
  stationIdx: number
  dispatchStrategy?: HeadwayStrategy
  ready: DepotVehicle[]
  repairs: DepotVehicle[]
  lastDispatchAt?: number
  lastDispatchWasShort?: boolean
  lastServiceDepartureAt?: number
  nextDispatchAt: number
  peakShortTurnActive: boolean
  nextDepartureShortTurn: boolean
  shortReturnSlots?: number[]
  plannedFullRemaining?: number
  plannedShortRemaining?: number
  plannedShortNewRemaining?: number
  plannedFullTarget?: number
  plannedShortTarget?: number
  shortTurnWindowStart?: number | null
}

export interface GameConfig {
  lineId: string
  scenarioId: string
}

export interface GameState {
  phase: 'home' | 'playing' | 'summary'
  cfg: GameConfig | null
  line: LineDef | null
  geo: LineGeometry | null
  signals: SignalSystemState
  turnbacks: TurnbackFacilityState[]
  time: number
  clock: number
  endAt: number
  paused: boolean
  speed: 1 | 5 | 15
  headwayStrategy: HeadwayStrategy
  // 各方向运行速度（米/秒）。null 表示使用线路设计速度。
  dirCruise: [number | null, number | null]
  trains: TrainState[]
  stations: StationState[]
  // 各站各方向开始聚集候车乘客的时刻（游戏时钟）：首班车预计到达前约 20 分钟开站。
  demandOpenAt: [number, number][]
  firstServiceExpectedAt?: [number, number][]
  slowZones: SlowZone[]
  events: GameEvent[]
  eventSeq: number
  eventLog: EventRecord[]
  log: LogEntry[]
  logSeq: number
  stats: StatsState
  fleet: FleetState
  depots: [DepotState, DepotState]
  nextDep: [number, number]
  dispatchQueue: [number, number]
  lastDepartureSent: [boolean, boolean]
  seq: number
  modal:
    | { kind: 'train'; trainId: string }
    | { kind: 'event'; eventId: string }
    | { kind: 'eventLog' }
    | { kind: 'strategy' }
    | null
  eventCooldownUntil: number
  lastNearMiss: number
  grade: string
  score: number
  lastMsg: string
  signalFocus?: { stationIdx: number; dir: Dir; sequence: number }
  controlFocus?: { kind: 'signal' | 'train' | 'station' | 'depot'; id: string; sequence: number }
  crowdNoticeAt?: number
  severeServiceGap?: boolean
}

export type Action =
  | { type: 'start'; cfg: GameConfig }
  | { type: 'tick'; dt: number }
  | { type: 'openTrain'; trainId: string }
  | { type: 'openEvent'; eventId: string }
  | { type: 'openEventLog' }
  | { type: 'requestSignalRepair'; eventId: string }
  | { type: 'startIncidentWork'; eventId: string }
  | { type: 'restoreIncident'; eventId: string }
  | { type: 'cancelIncidentControl'; eventId: string; controlIdx: number }
  | { type: 'focusIncidentControl'; eventId: string; controlIdx: number }
  | { type: 'focusEventSignal'; eventId: string }
  | { type: 'closeModal' }
  | { type: 'hold'; trainId: string }
  | { type: 'release'; trainId: string }
  | { type: 'emergencyStop'; trainId: string }
  | { type: 'releaseEmergencyStop'; trainId: string }
  | { type: 'departNow'; trainId: string }
  | { type: 'skip'; trainId: string }
  | { type: 'cancelSkip'; trainId: string }
  | { type: 'setExpressStops'; trainId: string; stationIdxs: number[] | null }
  | { type: 'setTurnbackPlan'; trainId: string; stationIdx: number }
  | { type: 'cancelTurnbackPlan'; trainId: string }
  | { type: 'operateTurnbackRoute'; stationIdx: number }
  | { type: 'setTurnbackMode'; stationIdx: number; mode: 'auto' | 'manual' }
  | { type: 'focusControl'; kind: 'train' | 'station' | 'depot'; id: string }
  | { type: 'addTrain' }
  | { type: 'dispatchDepot'; depotId: DepotId }
  | {
      type: 'setSignalMode'
      signalType: 'entry' | 'departure'
      stationIdx: number
      dir: Dir
      mode: SignalControlMode
    }
  | {
      type: 'setBlockSignalMode'
      sectionIdx: number
      boundaryIdx: number
      dir: Dir
      mode: SignalControlMode
    }
  | { type: 'removeTrain'; trainId: string }
  | { type: 'setSpeed'; speed: 1 | 5 | 15 }
  | { type: 'setDirCruise'; dir: Dir; vmax: number | null }
  | { type: 'setHeadwayStrategy'; strategy: HeadwayStrategy }
  | { type: 'setDepotHeadwayStrategy'; depotId: DepotId; strategy: HeadwayStrategy }
  | { type: 'openStrategy' }
  | { type: 'limitSpeed'; trainId: string; vmax: number }
  | { type: 'unlimitSpeed'; trainId: string }
  | {
      type: 'setOverride'
      trainId: string
      enabled?: boolean
      speed?: number
      passSignals?: boolean
    }
  | { type: 'togglePause' }
  | { type: 'answerEvent'; eventId: string; optionIdx: number }
  | { type: 'restart' }
