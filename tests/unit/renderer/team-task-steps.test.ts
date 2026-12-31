import { describe, expect, it } from 'vitest'
import { settledByStart, timelineLines, type Entry, type Step } from '../../../src/renderer/components/team/detail/TaskSteps'
import type { SubtaskRecord } from '../../../src/renderer/components/team/workbench/subtasks'

const step = (id: string, state: 'done' | 'todo' = 'done') => ({ key: `step:${id}`, at: 0, state, step: { row: { id }, state } }) as unknown as Entry
const ask = (id: string) => ({ key: `decision:${id}`, at: 0, state: 'done', decision: { id } }) as unknown as Entry
const shape = (entries: Entry[], open: Record<string, boolean> = {}) =>
  timelineLines(entries, open).map(line => line.kind === 'run' ? `run:${line.decisions.length}${line.open ? ':open' : ''}>${line.next}` : `${line.entry.key}>${line.next}`)

describe('team task timeline lines', () => {
  it('folds three or more questions in a row into one line, leaving shorter runs as they are', () => {
    expect(shape([step('a'), ask('1'), ask('2'), ask('3'), step('b', 'todo'), ask('4'), ask('5')])).toEqual([
      'step:a>done', 'run:3>todo', 'step:b>done', 'decision:4>done', 'decision:5>undefined',
    ])
  })

  it('puts finished steps in the order they were taken up, leaving the open work in board order', () => {
    const row = (id: string, state: Step['state'], createdAt: number) => ({ row: { id, createdAt }, state }) as unknown as Step
    const steps = [row('late', 'done', 300), row('early', 'rejected', 100), row('started', 'done', 50), row('b', 'todo', 1), row('a', 'running', 2)]
    // "started" was posted first but only taken up at 200.
    const records = new Map<string, SubtaskRecord>(steps.map(step => [step.row.id, {
      brief: null, updates: step.row.id === 'started' ? [{ status: 'in_progress', createdAt: 200 }] : [],
    } as unknown as SubtaskRecord]))
    expect(settledByStart(steps, records).map(step => step.row.id)).toEqual(['early', 'started', 'late', 'b', 'a'])
  })

  it('lists an unfolded run’s questions after it, the last leading on to the next step', () => {
    expect(shape([ask('1'), ask('2'), ask('3'), step('b', 'todo')], { 'decisions:1': true })).toEqual([
      'run:3:open>done', 'decision:1>done', 'decision:2>done', 'decision:3>todo', 'step:b>undefined',
    ])
  })
})
