import type { Action, GameState, HeadwayStrategy } from '../game/types'
import { effectiveHeadwayMin } from '../game/scenarios'

const PERIOD_LABEL = (s: GameState) => (effectiveHeadwayMin(s) <= 4 ? '高峰' : '平峰')

const OPTIONS: { key: Exclude<HeadwayStrategy, 'default'>; label: string }[] = [
  { key: 'offpeak', label: '平峰' },
  { key: 'peak', label: '高峰' },
  { key: 'continuous', label: '不间断' },
]

export default function StrategyModal({
  s,
  dispatch,
}: {
  s: GameState
  dispatch: (a: Action) => void
}) {
  const apply = (strategy: HeadwayStrategy) => {
    dispatch({ type: 'setHeadwayStrategy', strategy })
    dispatch({ type: 'closeModal' })
  }
  return (
    <div className="modal-mask" onClick={() => dispatch({ type: 'closeModal' })}>
      <div className="modal strategy-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="ev-ico">🛤</span>
          <h3>车库发车策略</h3>
          <button className="evlog-close" onClick={() => dispatch({ type: 'closeModal' })}>
            关闭
          </button>
        </div>
        <div className="strategy-section">
          <span className="strategy-title">统一设置两端车库</span>
          <button
            className={`strategy-opt ${s.headwayStrategy === 'default' ? 'on' : ''}`}
            onClick={() => apply('default')}
          >
            <b>默认（{PERIOD_LABEL(s)}）</b>
          </button>
          {OPTIONS.map((opt) => (
            <button
              key={opt.key}
              className={`strategy-opt ${s.headwayStrategy === opt.key ? 'on' : ''}`}
              onClick={() => apply(opt.key)}
            >
              <b>{opt.label}</b>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
