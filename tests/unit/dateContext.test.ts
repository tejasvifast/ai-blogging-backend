import { buildSystemPrompt, dateContext } from '../../src/modules/ai/prompts/system'

describe('dateContext', () => {
  it('states the current date and year', () => {
    const note = dateContext(new Date('2026-12-08T10:00:00Z'))
    expect(note).toContain('December 8, 2026')
    expect(note).toContain('must be 2026')
  })

  it('is included in the article system prompt', () => {
    expect(buildSystemPrompt()).toContain(`Today's date is`)
  })
})
