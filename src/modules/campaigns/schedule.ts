/**
 * Slot maths for campaigns: turn "HH:mm" daily slots in an IANA timezone into
 * concrete UTC instants, without a date library.
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** Wall-clock parts of `date` as seen in `tz`. */
function partsIn(date: Date, tz: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const get = (type: string) => Number(fmt.formatToParts(date).find((p) => p.type === type)?.value)
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute'), s: get('second') }
}

/** Offset (ms) of `tz` from UTC at instant `date`. */
function offsetMs(date: Date, tz: string): number {
  const p = partsIn(date, tz)
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s)
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

/** UTC instant for a wall-clock time in `tz` (DST-safe via a second pass). */
export function zonedTimeToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, h, min)
  const first = guess - offsetMs(new Date(guess), tz)
  return new Date(guess - offsetMs(new Date(first), tz))
}

/** Today's date (YYYY-MM-DD) in `tz`. */
export function todayIn(tz: string, now = new Date()): string {
  const p = partsIn(now, tz)
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`
}

export interface SlotOptions {
  count: number
  timeSlots: string[]
  timezone: string
  /** YYYY-MM-DD in `timezone`; defaults to today. */
  startDate?: string | undefined
  now?: Date
}

/**
 * The next `count` slot instants, walking day by day through the sorted daily
 * slots from `startDate`, skipping any that are already in the past.
 */
export function computeSlotTimes(opts: SlotOptions): Date[] {
  const now = opts.now ?? new Date()
  const slots = [...new Set(opts.timeSlots)]
    .map((s) => {
      const m = TIME_RE.exec(s)
      if (!m) throw new Error(`Invalid time slot "${s}" (expected HH:mm)`)
      return { h: Number(m[1]), min: Number(m[2]) }
    })
    .sort((a, b) => a.h * 60 + a.min - (b.h * 60 + b.min))
  if (slots.length === 0) throw new Error('At least one time slot is required')

  const start = DATE_RE.exec(opts.startDate ?? todayIn(opts.timezone, now))
  if (!start) throw new Error('startDate must be YYYY-MM-DD')
  // Calendar-day cursor kept in UTC purely for date arithmetic.
  const cursor = new Date(Date.UTC(Number(start[1]), Number(start[2]) - 1, Number(start[3])))

  const out: Date[] = []
  // Hard stop so a bad input can never loop forever.
  for (let day = 0; out.length < opts.count && day < 400; day++) {
    for (const s of slots) {
      const at = zonedTimeToUtc(
        cursor.getUTCFullYear(),
        cursor.getUTCMonth() + 1,
        cursor.getUTCDate(),
        s.h,
        s.min,
        opts.timezone,
      )
      if (at.getTime() > now.getTime()) out.push(at)
      if (out.length === opts.count) break
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return out
}
