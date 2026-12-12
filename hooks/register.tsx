import { atom, read, update } from 'claude-code'
import type { Color, EngineInterface, Register, SessionMeasureInput } from 'claude-code'

import type { UsageSnapshot, UsageWindow } from '../types'

const snapshot = atom({ plugin: 'usage-bars', key: 'snapshot' } as const, null)
const warned = atom({ plugin: 'usage-bars', key: 'warned' } as const, [])

const CELLS = 8
const WARN_AT = 90
const BRIGHT_GREEN = '#2ee66b'

const LABELS: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Sem',
  spend_limit: 'Gasto',
}

function bar(percent: number): string {
  const clamped = Math.max(0, Math.min(100, percent))
  const full = Math.round((clamped / 100) * CELLS)

  return '━'.repeat(full) + '─'.repeat(CELLS - full)
}

function colorFor(percent: number): Color {
  if (percent >= 85) return 'error'
  if (percent >= 60) return 'warning'

  return BRIGHT_GREEN
}

function untilReset(resetsAt: string | undefined, now: number): string {
  if (!resetsAt) return ''
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const minutes = Math.round(ms / 60000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return `↻${days}d${hours}h`
  if (hours > 0) return `↻${hours}h${mins}m`

  return `↻${mins}m`
}

function toSnapshot(u: Pick<SessionMeasureInput, 'context' | 'rateLimits' | 'cost'>): UsageSnapshot {
  return {
    windows: u.rateLimits.map(w => ({ kind: w.kind, percentUsed: w.percentUsed, resetsAt: w.resetsAt })),
    contextPercent: u.context.percent ?? null,
    costUsd: u.cost?.usd ?? null,
  }
}

/** Context fill against the compaction window, as the app's own indicator shows it. */
async function contextPercentOf($: EngineInterface, fallback: number | undefined): Promise<number | null> {
  try {
    const { context } = await $.session.usage({ breakdown: 'summary' })
    const pct = context.breakdown?.percentage
    if (typeof pct === 'number' && Number.isFinite(pct)) return pct
  } catch {
    // no session bound yet: fall back to the model-window figure
  }

  return fallback ?? null
}

async function warnPast90($: EngineInterface, windows: UsageWindow[]): Promise<void> {
  const done = await read($, warned)
  const fresh = windows.filter(w => w.percentUsed >= WARN_AT && !done.includes(`${w.kind}@${w.resetsAt ?? ''}`))
  if (fresh.length === 0) return
  for (const w of fresh) {
    $.ui.toast(`Uso ${LABELS[w.kind] ?? w.kind} al ${Math.round(w.percentUsed)}%`)
  }
  await update($, warned, list => [...list, ...fresh.map(w => `${w.kind}@${w.resetsAt ?? ''}`)].slice(-20))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const usage = await $.session.usage()
    const contextPercent = await contextPercentOf($, usage.context.percent)
    await update($, snapshot, () => ({ ...toSnapshot(usage), contextPercent }))

    return result
  })

  on('session.measure', async ($, e, next) => {
    const previous = await read($, snapshot)
    const contextPercent = e.changed.includes('context') || previous === null
      ? await contextPercentOf($, e.context.percent)
      : previous.contextPercent
    const snap = { ...toSnapshot(e), contextPercent }
    await update($, snapshot, () => snap)
    await warnPast90($, snap.windows)

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const snap = await read($, snapshot)
    if (e.props.hasSurvey || snap === null) return next(e)

    const rows: { label: string; percent: number; extra: string }[] = []
    const now = await $.clock.now()
    for (const w of snap.windows) {
      rows.push({ label: LABELS[w.kind] ?? w.kind, percent: w.percentUsed, extra: untilReset(w.resetsAt, now) })
    }
    if (snap.contextPercent !== null) {
      rows.push({ label: 'Ctx', percent: snap.contextPercent, extra: '' })
    }
    if (rows.length === 0) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'

    return (
      <Box
        width="100%"
        flexDirection="row"
        flexWrap="nowrap"
        alignItems="center"
        justifyContent="center"
        gap={2}
        overflow="hidden"
      >
        {rows.map(r => (
          <Box key={r.label} flexDirection="row" flexWrap="nowrap" alignItems="center" gap={1} flexShrink={0}>
            <Text dimColor size="caption">
              {r.label}
            </Text>
            {isTerminal ? (
              <Text mono color={colorFor(r.percent)}>
                {bar(r.percent)}
              </Text>
            ) : (
              <Box width={CELLS} height={1} flexDirection="column" justifyContent="center">
                <Box width="100%" height="30%" backgroundColor="subtle" overflow="hidden">
                  <Box
                    width={`${Math.max(0, Math.min(100, r.percent))}%`}
                    height="100%"
                    backgroundColor={colorFor(r.percent)}
                  />
                </Box>
              </Box>
            )}
            <Text tabular size="caption">
              {Math.round(r.percent)}%
            </Text>
            {r.extra ? (
              <Text dimColor size="caption">
                {r.extra}
              </Text>
            ) : null}
          </Box>
        ))}
        {snap.costUsd !== null ? (
          <Text dimColor size="caption">
            ${snap.costUsd.toFixed(2)}
          </Text>
        ) : null}
      </Box>
    )
  })
}
