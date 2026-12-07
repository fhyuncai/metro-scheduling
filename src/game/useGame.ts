import { useEffect, useReducer, useRef, useState } from 'react'
import type { Action, GameState } from './types'
import { applyAction } from './engine'
import { SHIFT_END, SHIFT_START } from './constants'
import { loadGame, saveGame } from './save'

const initialState = (): GameState => ({
  phase: 'home',
  cfg: null,
  line: null,
  geo: null,
  time: SHIFT_START,
  clock: SHIFT_START,
  endAt: SHIFT_END,
  paused: false,
  speed: 1,
  headwayStrategy: 'default',
  dirCruise: [null, null],
  trains: [],
  stations: [],
  demandOpenAt: [],
  signals: { blocks: [[], []], departures: [], entries: [], blockSignals: [] },
  turnbacks: [],
  slowZones: [],
  events: [],
  eventSeq: 0,
  eventLog: [],
  log: [],
  logSeq: 0,
  stats: {
    arrivals: 0,
    punctual: 0,
    satisfaction: 90,
    safety: 100,
    effSum: 0,
    effCount: 0,
    nearMiss: 0,
    resolved: 0,
    missed: 0,
    boardTotal: 0,
    waitTotal: 0,
  },
  fleet: { active: 0, spare: 0, max: 0 },
  depots: [
    {
      id: 0, stationIdx: 0, ready: [], repairs: [], nextDispatchAt: 0,
      peakShortTurnActive: false, nextDepartureShortTurn: false,
    },
    {
      id: 1, stationIdx: 0, ready: [], repairs: [], nextDispatchAt: 0,
      peakShortTurnActive: false, nextDepartureShortTurn: false,
    },
  ],
  nextDep: [0, 0],
  dispatchQueue: [0, 0],
  lastDepartureSent: [false, false],
  seq: 1,
  modal: null,
  eventCooldownUntil: 0,
  lastNearMiss: 0,
  grade: '',
  score: 0,
  lastMsg: '',
})

function reducer(s: GameState, a: Action): GameState {
  if (a.type === 'tick' && (s.phase !== 'playing' || s.paused || s.modal)) return s
  return applyAction(structuredClone(s), a)
}

export function useGame() {
  const [state, dispatch] = useReducer(reducer, undefined, () => loadGame() ?? initialState())
  const [saveFailed, setSaveFailed] = useState(false)
  const latestState = useRef(state)

  useEffect(() => {
    latestState.current = state
  }, [state])

  useEffect(() => {
    const persist = () => setSaveFailed(!saveGame(latestState.current))
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') persist()
    }
    const interval = setInterval(persist, 5000)
    window.addEventListener('pagehide', persist)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(interval)
      window.removeEventListener('pagehide', persist)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  useEffect(() => {
    setSaveFailed(!saveGame(latestState.current))
  }, [state.phase, state.paused, state.modal])

  const speed = state.speed
  const running = state.phase === 'playing' && !state.paused && !state.modal
  // 仿真按显示器刷新推进（60Hz 屏上约每 16ms 一帧），倍速只放大这一帧的仿真时长。
  // 这样 1× 和 15× 都保持流畅，不会再被固定 200ms 间隔卡成同一套低帧率。
  useEffect(() => {
    if (!running) return
    let frame = 0
    let last = performance.now()
    const loop = (now: number) => {
      const realDt = Math.min(0.05, (now - last) / 1000)
      last = now
      if (realDt > 0) dispatch({ type: 'tick', dt: realDt * speed })
      frame = requestAnimationFrame(loop)
    }
    frame = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(frame)
  }, [running, speed, dispatch])

  return { state, dispatch, saveFailed }
}
