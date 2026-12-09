import { createCampaignSchema } from '../../src/modules/campaigns/campaigns.validator'
import { manualSlots } from '../../src/modules/campaigns/campaigns.service'

const categoryId = 'ckz1y2x3w0000abcdefghijkl'

describe('manual campaigns', () => {
  it('spreads slots two hours apart from 09:00, capped at 8', () => {
    expect(manualSlots(5)).toEqual(['09:00', '11:00', '13:00', '15:00', '17:00'])
    expect(manualSlots(20)).toHaveLength(8)
    expect(manualSlots(0)).toEqual(['09:00'])
  })

  it('accepts MANUAL with topics and no seed topic or days', () => {
    const r = createCampaignSchema.safeParse({ researchMode: 'MANUAL', topics: ['Best laptops under 40k'], categoryId })
    expect(r.success).toBe(true)
  })

  it('requires topics for MANUAL, and seedTopic + days otherwise', () => {
    expect(createCampaignSchema.safeParse({ researchMode: 'MANUAL', categoryId }).success).toBe(false)
    expect(createCampaignSchema.safeParse({ researchMode: 'WEB_SEARCH', categoryId }).success).toBe(false)
    expect(
      createCampaignSchema.safeParse({ researchMode: 'WEB_SEARCH', seedTopic: 'EVs', days: 1, categoryId }).success,
    ).toBe(true)
  })
})
