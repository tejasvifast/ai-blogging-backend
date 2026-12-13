import {
  cronConfigToJobData,
  pickCronTopic,
} from '../../src/modules/scheduler/jobs/generatePost.job'

const base = { categoryId: 'cat1', authorId: 'user1' }

describe('pickCronTopic', () => {
  const topics = ['A', 'B', 'C']

  it('rotates through every topic before repeating', () => {
    expect([0, 1, 2, 3, 4].map((n) => pickCronTopic(topics, n))).toEqual(['A', 'B', 'C', 'A', 'B'])
  })

  it('handles a single topic and rejects an empty list', () => {
    expect(pickCronTopic(['Only'], 7)).toBe('Only')
    expect(() => pickCronTopic([], 0)).toThrow()
  })
})

describe('cronConfigToJobData', () => {
  it('carries the whole topic list so each run can pick its own', () => {
    const data = cronConfigToJobData('cron1', { ...base, topics: [' A ', '', 'B'] })
    expect(data).toMatchObject({
      topic: 'A',
      topics: ['A', 'B'],
      source: 'cron',
      cronJobId: 'cron1',
    })
  })

  it('uses the single topic and omits the list when there is only one', () => {
    const data = cronConfigToJobData('cron1', { ...base, topic: 'Weekly AI news' })
    expect(data.topic).toBe('Weekly AI news')
    expect(data.topics).toBeUndefined()
  })

  it('throws when no topic is configured', () => {
    expect(() => cronConfigToJobData('cron1', { ...base })).toThrow()
  })
})
