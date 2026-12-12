import { atom, read, update } from 'claude-code'
import type { Color, EngineInterface, Register, SessionMeasureInput } from 'claude-code'

import type { UsageSnapshot, UsageWindow } from '../types'

const snapshot = atom({ plugin: 'usage-bars', key: 'snapshot' } as const, null)
const warned = atom({ plugin: 'usage-bars', key: 'warned' } as const, [])

const CELLS = 8
const WARN_AT = 90
const RETRY_MS = 5_000
const MAX_RETRIES = 24
const BRIGHT_GREEN = '#2ee66b'
const YELLOW = '#ffd60a'
const RED = '#ff3b30'
const TRACK = 'rgba(138, 138, 138, 0.3)'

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
  if (percent >= 85) return RED
  if (percent >= 60) return YELLOW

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

type PlanWindow = { label?: string; percentUsed?: number; resetsAt?: string }

/** The app's own name for a plan window, as the usage card shows it, mapped to the API's kind. */
function kindOfLabel(label: string): string | null {
  const l = label.toLowerCase()
  if (l.includes('5-hour') || l.includes('5 hour')) return 'five_hour'
  if (l.includes('weekly') && l.includes('all models')) return 'seven_day'

  return null
}

/**
 * The plan's limits as the desktop app reads them, for the moment before the
 * session's first response reports its own (rateLimits is empty until then).
 * Empty off the desktop app, or where plan limits do not apply.
 */
async function planWindows($: EngineInterface): Promise<UsageWindow[]> {
  try {
    const result = await $.mcp.call('ccd_session_mgmt', 'get_usage', {})
    if (result.isError) return []
    const block = result.content.find(c => c.type === 'text')
    const text = block && 'text' in block ? String(block.text) : ''
    const parsed = JSON.parse(text) as { plan?: { status?: string; windows?: PlanWindow[] } }
    if (parsed.plan?.status !== 'ok') return []
    const windows: UsageWindow[] = []
    for (const w of parsed.plan.windows ?? []) {
      const kind = w.label ? kindOfLabel(w.label) : null
      if (kind && typeof w.percentUsed === 'number') {
        windows.push({ kind, percentUsed: w.percentUsed, resetsAt: w.resetsAt })
      }
    }

    return windows
  } catch {
    return []
  }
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

/** Re-read everything now: the app's plan windows first, then this session's own figures. */
async function refreshNow($: EngineInterface): Promise<void> {
  const usage = await $.session.usage()
  const contextPercent = await contextPercentOf($, usage.context.percent)
  const base = toSnapshot(usage)
  const fromApp = await planWindows($)
  const windows = fromApp.length > 0 ? fromApp : base.windows
  const snap = { ...base, windows, contextPercent }
  await update($, snapshot, () => snap)
  await warnPast90($, snap.windows)
  $.ui.toast('Uso actualizado')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const usage = await $.session.usage()
    const contextPercent = await contextPercentOf($, usage.context.percent)
    const base = toSnapshot(usage)
    const windows = base.windows.length > 0 ? base.windows : await planWindows($)
    await update($, snapshot, () => ({ ...base, windows, contextPercent }))

    // The app's tools may not be connected yet when the session starts: try again
    // every few seconds, for up to two minutes, until the plan windows arrive.
    if (windows.length === 0) {
      let tries = 0
      const timer = $.clock.every(RETRY_MS, () => {
        tries += 1
        void (async () => {
          const current = await read($, snapshot)
          if (current && current.windows.length > 0) return timer.cancel()
          const found = await planWindows($)
          if (found.length > 0) {
            await update($, snapshot, snap => (snap && snap.windows.length > 0 ? snap : { ...(snap ?? base), windows: found }))
            timer.cancel()
          } else if (tries >= MAX_RETRIES) {
            timer.cancel()
          }
        })()
      })
    }

    return result
  })

  on('session.measure', async ($, e, next) => {
    const previous = await read($, snapshot)
    const contextPercent = e.changed.includes('context') || previous === null
      ? await contextPercentOf($, e.context.percent)
      : previous.contextPercent
    const fresh = toSnapshot(e)
    // Keep the windows read from the app at start until a response reports its own.
    let windows = fresh.windows.length > 0 ? fresh.windows : (previous?.windows ?? [])
    if (windows.length === 0) windows = await planWindows($)
    const snap = { ...fresh, windows, contextPercent }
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

    const { Box, Text, Button } = $.ui.resolve(e)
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
                <Box width="100%" height="30%" backgroundColor={TRACK} overflow="hidden">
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
        <Button key="refresh" plain label="Actualizar uso" onPress={() => void refreshNow($)}>
          <Text dimColor size="caption">
            ⟳
          </Text>
        </Button>
      </Box>
    )
  })
}
