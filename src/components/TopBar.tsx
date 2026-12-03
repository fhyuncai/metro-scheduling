import { useEffect, useRef, useState } from 'react'
import type { Action, GameState } from '../game/types'
import { fmtClock } from '../game/engine'
import { SCENARIOS } from '../game/scenarios'

type GameMenuAction = 'restart' | 'exit'

export default function TopBar({
  s,
  dispatch,
}: {
  s: GameState
  dispatch: (a: Action) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmAction, setConfirmAction] = useState<GameMenuAction | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const punct = s.stats.arrivals ? Math.round((100 * s.stats.punctual) / s.stats.arrivals) : 100
  const scen = SCENARIOS.find((x) => x.id === s.cfg!.scenarioId)

  useEffect(() => {
    if (!menuOpen) return
    const closeMenu = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    window.addEventListener('pointerdown', closeMenu)
    return () => window.removeEventListener('pointerdown', closeMenu)
  }, [menuOpen])

  const requestAction = (action: GameMenuAction) => {
    setMenuOpen(false)
    setConfirmAction(action)
  }

  const runConfirmedAction = () => {
    if (confirmAction === 'restart' && s.cfg) dispatch({ type: 'start', cfg: s.cfg })
    if (confirmAction === 'exit') dispatch({ type: 'restart' })
    setConfirmAction(null)
  }

  return (
    <>
      <div className="topbar">
        <div className="top-row">
          <div className="line-chip" ref={menuRef}>
            <button
              type="button"
              className="line-dot game-menu-trigger"
              style={{ background: s.line!.color }}
              aria-label="打开游戏菜单"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            />
            <b>{s.line!.name}</b>
            <span className="scen-tag">
              {scen?.icon} {scen?.name}
            </span>
            {menuOpen && (
              <div className="game-menu" role="menu" aria-label="游戏菜单">
                <button type="button" role="menuitem" onClick={() => requestAction('restart')}>
                  <span>↻</span>
                  <span><b>重新开始</b><small>重新开始当前线路与场景</small></span>
                </button>
                <button type="button" role="menuitem" className="danger" onClick={() => requestAction('exit')}>
                  <span>⏻</span>
                  <span><b>退出游戏</b><small>返回线路选择</small></span>
                </button>
              </div>
            )}
          </div>
          <div className="clock">{fmtClock(s.clock)}</div>
          <button
            className={`pause-btn ${s.paused ? 'on' : ''}`}
            onClick={() => dispatch({ type: 'togglePause' })}
          >
            {s.paused ? '▶' : '⏸'}
          </button>
        </div>
        <div className="top-row2">
          <div className="speed">
            {([1, 5, 15] as const).map((sp) => (
              <button
                key={sp}
                title={`现实 1 秒 ≈ 游戏 ${(0.05 * sp).toFixed(2)} 分钟`}
                className={s.speed === sp ? 'on' : ''}
                onClick={() => dispatch({ type: 'setSpeed', speed: sp })}
              >
                {sp}×
              </button>
            ))}
          </div>
          <button
            type="button"
            className="strategy-btn"
            aria-label="发车策略"
            title="发车策略"
            onClick={() => dispatch({ type: 'openStrategy' })}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="currentColor"
                d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.2 7.2 0 0 0-1.63-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.58.22-1.13.53-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.4.31.6.22l2.39-.96c.5.41 1.05.72 1.63.94l.36 2.54c.05.24.26.42.5.42h3.84c.24 0 .45-.18.5-.42l.36-2.54c.58-.22 1.13-.53 1.63-.94l2.39.96c.22.09.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"
              />
            </svg>
          </button>
          <div className="mini-stats">
            <span>准点 {punct}%</span>
            <span>满意 {Math.round(s.stats.satisfaction)}</span>
            <span>安全 {Math.round(s.stats.safety)}</span>
          </div>
        </div>
      </div>

      {confirmAction && (
        <div className="confirm-mask" onClick={() => setConfirmAction(null)}>
          <div
            className="confirm-card game-menu-confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="game-menu-confirm-title"
            onClick={(event) => event.stopPropagation()}
          >
            <b id="game-menu-confirm-title">
              {confirmAction === 'restart' ? '确认重新开始？' : '确认退出游戏？'}
            </b>
            <p>
              {confirmAction === 'restart'
                ? '当前进度将被清除，并从当前线路与场景的开局重新开始。'
                : '当前进度将被清除，并返回线路选择界面。'}
            </p>
            <div className="confirm-actions">
              <button className="btn" onClick={() => setConfirmAction(null)}>取消</button>
              <button className="btn danger" onClick={runConfirmedAction}>
                {confirmAction === 'restart' ? '重新开始' : '退出游戏'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
