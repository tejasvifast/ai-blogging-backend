import { computeSlotTimes, zonedTimeToUtc, todayIn } from '../../src/modules/campaigns/schedule'

const SLOTS = ['09:00', '13:00', '17:00', '21:00']

describe('zonedTimeToUtc', () => {
  it('converts IST wall time to UTC (+05:30)', () => {
    expect(zonedTimeToUtc(2026, 12, 8, 9, 0, 'Asia/Kolkata').toISOString()).toBe('2026-12-08T03:30:00.000Z')
  })

  it('handles DST zones on both sides of the switch', () => {
    // New York: EST (-5) in January, EDT (-4) in July.
    expect(zonedTimeToUtc(2026, 1, 15, 9, 0, 'America/New_York').toISOString()).toBe('2026-01-15T14:00:00.000Z')
    expect(zonedTimeToUtc(2026, 7, 15, 9, 0, 'America/New_York').toISOString()).toBe('2026-07-15T13:00:00.000Z')
  })
})

describe('computeSlotTimes', () => {
  it('fills 4 slots per day from the start date', () => {
    const now = new Date('2026-12-01T00:00:00Z')
    const out = computeSlotTimes({ count: 8, timeSlots: SLOTS, timezone: 'Asia/Kolkata', startDate: '2026-12-08', now })
    expect(out.map((d) => d.toISOString())).toEqual([
      '2026-12-08T03:30:00.000Z',
      '2026-12-08T07:30:00.000Z',
      '2026-12-08T11:30:00.000Z',
      '2026-12-08T15:30:00.000Z',
      '2026-12-09T03:30:00.000Z',
      '2026-12-09T07:30:00.000Z',
      '2026-12-09T11:30:00.000Z',
      '2026-12-09T15:30:00.000Z',
    ])
  })

  it('skips slots already past today and rolls into tomorrow', () => {
    // 14:00 IST on Dec 8 → 17:00 and 21:00 left today.
    const now = new Date('2026-12-08T08:30:00Z')
    const out = computeSlotTimes({ count: 4, timeSlots: SLOTS, timezone: 'Asia/Kolkata', now })
    expect(out.map((d) => d.toISOString())).toEqual([
      '2026-12-08T11:30:00.000Z',
      '2026-12-08T15:30:00.000Z',
      '2026-12-09T03:30:00.000Z',
      '2026-12-09T07:30:00.000Z',
    ])
  })

  it('sorts and de-duplicates slots', () => {
    const now = new Date('2026-12-01T00:00:00Z')
    const out = computeSlotTimes({
      count: 2,
      timeSlots: ['21:00', '09:00', '09:00'],
      timezone: 'Asia/Kolkata',
      startDate: '2026-12-08',
      now,
    })
    expect(out.map((d) => d.toISOString())).toEqual(['2026-12-08T03:30:00.000Z', '2026-12-08T15:30:00.000Z'])
  })

  it('rejects bad slots', () => {
    expect(() => computeSlotTimes({ count: 1, timeSlots: ['9am'], timezone: 'Asia/Kolkata' })).toThrow(/HH:mm/)
  })

  it('reports today in the given timezone', () => {
    // 20:00 UTC Dec 8 is already Dec 9 in IST.
    expect(todayIn('Asia/Kolkata', new Date('2026-12-08T20:00:00Z'))).toBe('2026-12-09')
  })
})
