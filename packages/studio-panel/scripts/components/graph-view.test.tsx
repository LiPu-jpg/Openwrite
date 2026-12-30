/**
 * Graph/DAG epoch-driven refetch (component layer, offline).
 *
 * GraphView mounts the review/delivery DAG views with `key={epochs.tasks}`:
 * a tasks mutation bumps the epoch, remounts ReviewDagView, and the remount
 * refetches `/dog/graphs`. These tests pin that loop with:
 *   - the WorkbenchStore module mocked to a controllable epoch snapshot;
 *   - `@xyflow/react` and `elkjs` mocked (canvas rendering/layout are
 *     browser-QA territory; the fetch/remount contract is what matters here);
 *   - `fetchStudioApi` counted per path.
 */
import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphView } from '../../src/client/GraphView.tsx'

/** Mutable epoch state shared with the WorkbenchStore mock. */
const harness = vi.hoisted(() => ({ tasksEpoch: 0 }))

vi.mock('../../src/client/WorkbenchStore.ts', () => ({
  useWorkbench: () => ({
    context: null,
    contextEpoch: 0,
    workspaceError: null,
    epochs: {
      workspace: 0, manuscript: 0, outline: 0, assets: 0,
      tasks: harness.tasksEpoch, benchmark: 0, models: 0,
      dag: 0, graph: 0, research: 0, revisions: 0,
    },
  }),
}))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  MarkdownText: ({ text }: { text: string }) => <div>{text}</div>,
}))

vi.mock('@xyflow/react', () => ({
  ReactFlow: ({ nodes, children }: { nodes?: { id: string; data?: { label?: unknown } }[]; children?: unknown }) => (
    <div data-testid="react-flow">
      {(nodes ?? []).map(node => <div key={node.id} data-node-id={node.id}>{node.data?.label as never}</div>)}
      {children as never}
    </div>
  ),
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  Controls: () => null,
  MarkerType: { ArrowClosed: 'arrowclosed' },
  useNodesState: (initial: unknown) => useState(initial),
  useEdgesState: (initial: unknown) => useState(initial),
}))

vi.mock('elkjs/lib/elk.bundled.js', () => ({
  default: class ElkStub {
    async layout(graph: { children?: { id: string }[] }) {
      return { children: (graph.children ?? []).map((child, index) => ({ id: child.id, x: index * 240, y: 0 })) }
    }
  },
}))

const t = (key: string): string => key

const CONTINUITY = {
  truth: { current_state: '', ledger: '', relationships: '' },
  foreshadowing: { nodes: [], total: 0 },
  foreshadowing_validation: { valid: true, errors: [] },
  relationship_graph: { nodes: [], edges: [], truncated: false },
  workflows: [],
}

const DOG_SURFACE = {
  chapter_id: 'ch_001',
  chapters: ['ch_001'],
  review_framework: {
    id: 'openwrite.standard-chapter-review', version: '1.0.0',
    revision: `sha256:${'a'.repeat(64)}`,
    invariants: { domain_count: 6, legacy_check_count: 37, criterion_count: 20 },
  },
  review: {
    graph: {
      root: 'root',
      nodes: { root: { title: '交付决策' }, context: { title: '上下文完整性' } },
      contains: [{ parent: 'root', child: 'context' }],
      dependsOn: [{ source: 'root', target: 'context' }],
    },
    manifest: { qualityScore: 80, coverage: 0.9, gateStatus: 'pass', deliveryStatus: 'advisory_pass' },
    records: { context: { status: 'pass' } },
  },
  delivery: null,
}

function makeApi() {
  const dogCalls: string[] = []
  const fetchStudioApi = vi.fn(async (path: string) => {
    if (path === '/continuity') return CONTINUITY
    if (path.startsWith('/dog/graphs')) {
      dogCalls.push(path)
      return DOG_SURFACE
    }
    throw new Error(`unexpected GET ${path}`)
  })
  return { fetchStudioApi, dogCalls }
}

function renderView(api: ReturnType<typeof makeApi>) {
  const props = {
    fetchStudioApi: api.fetchStudioApi,
    postStudioApi: vi.fn(async () => ({})),
    t,
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return render(<GraphView {...(props as any)} />)
}

describe('GraphView DAG epoch refresh', () => {
  beforeEach(() => {
    harness.tasksEpoch = 0
  })

  it('explains execution versus delivery and exposes the author confirmation action', async () => {
    const api = makeApi()
    api.fetchStudioApi.mockImplementationOnce(async () => ({...CONTINUITY, workflows: [{chapter_id: 'ch_001', current_stage: 'user_confirm', stages: [{name: 'review', status: 'completed'}, {name: 'user_confirm', status: 'pending'}]}]}))
    renderView(api)
    fireEvent.click(await screen.findByText(/graph\.workflows/))
    expect(await screen.findByText('graph.workflow.confirmHint')).toBeTruthy()
    expect(screen.getByText('graph.workflow.executionHint')).toBeTruthy()
  })

  it('refetches /dog/graphs when the tasks epoch bumps', async () => {
    const api = makeApi()
    const view = renderView(api)

    // Continuity loads on mount, then switch to the review DAG segment.
    await screen.findByText(/graph\.reviewDag/)
    fireEvent.click(screen.getByText(/graph\.reviewDag/))

    // DAG surface loads and renders the mocked canvas nodes. (ReviewDagView
    // fetches twice on mount: once with chapter='', then again after it
    // adopts the server-returned chapter — both land before settle.)
    await screen.findByText('交付决策')
    expect(screen.getByText(/graph\.reviewFramework v1\.0\.0/).textContent).toContain(
      '6 graph.reviewDomains · 37 graph.reviewChecks · 20 graph.reviewCriteria',
    )
    expect(api.dogCalls.length).toBeGreaterThanOrEqual(1)
    expect(api.dogCalls[0]).toBe('/dog/graphs')
    const settled = api.dogCalls.length

    // A tasks mutation bumps epochs.tasks → key remount → refetch.
    harness.tasksEpoch = 1
    view.rerender(
      <GraphView
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        {...({ fetchStudioApi: api.fetchStudioApi, postStudioApi: vi.fn(async () => ({})), t } as any)}
      />,
    )
    await waitFor(() => expect(api.dogCalls.length).toBeGreaterThan(settled))

    // Without an epoch change there is no further refetch.
    const refetched = api.dogCalls.length
    await screen.findByText('交付决策')
    expect(api.dogCalls.length).toBe(refetched)
  })

  it('fetches /continuity exactly once on mount', async () => {
    const api = makeApi()
    renderView(api)
    await waitFor(() => expect(api.fetchStudioApi).toHaveBeenCalledWith('/continuity'))
    await screen.findByText(/graph\.reviewDag/)
    const continuityCalls = api.fetchStudioApi.mock.calls.filter(([path]) => path === '/continuity')
    expect(continuityCalls.length).toBe(1)
  })
})


describe('GraphView related people', () => {
  it('deduplicates neighbors by ID while retaining distinct same-name people and all edges', async () => {
    const api = makeApi()
    const edges = [
      { id: 'friend', source: 'a', target: 'b', label: '朋友' },
      { id: 'partner', source: 'a', target: 'b', label: '搭档' },
      { id: 'reverse', source: 'b', target: 'a', label: '信任' },
      { id: 'same-name', source: 'a', target: 'c', label: '认识' },
      { id: 'self', source: 'a', target: 'a', label: '自省' },
    ]
    api.fetchStudioApi.mockImplementation(async () => ({ ...CONTINUITY, relationship_graph: {
      nodes: [
        { id: 'a', label: '沈烬', kind: 'character' },
        { id: 'b', label: '顾衡', kind: 'character', description: '医师' },
        { id: 'c', label: '顾衡', kind: 'character', description: '守卫' },
      ], edges, truncated: false,
    } }))
    const view = renderView(api)
    fireEvent.click(await screen.findByRole('button', { name: /graph.relationships/ }))
    await waitFor(() => expect(view.container.querySelector('[data-node-id="a"]')).not.toBeNull())
    fireEvent.click(view.container.querySelector('[data-node-id="a"]')!)
    const detail = screen.getByRole('complementary')
    expect(within(detail).getAllByRole('button', { name: '顾衡' })).toHaveLength(2)
    expect(within(detail).queryByRole('button', { name: '沈烬' })).toBeNull()
    expect(view.container.querySelectorAll('[data-edge-id]')).toHaveLength(5)
    fireEvent.click(within(detail).getAllByRole('button', { name: '顾衡' })[1]!)
    expect(await screen.findByText('守卫')).not.toBeNull()
    expect(within(screen.getByRole('complementary')).getAllByRole('button', { name: '沈烬' })).toHaveLength(1)
  })

  it('renders the foreshadowing SVG at native 1:1 dimensions instead of stretching narrow viewBoxes', async () => {
    const api = makeApi()
    api.fetchStudioApi.mockImplementation(async () => ({
      ...CONTINUITY,
      foreshadowing: {
        nodes: [
          { id: 'fs_1', content: '青铜星盘为何会对李青产生共鸣', weight: 9, layer: '主线', status: '埋伏', target_chapter: 'ch_005', tags: [] },
          { id: 'fs_2', content: '谁泄露了沈澜今夜渡江的行踪', weight: 7, layer: '支线', status: '待收', target_chapter: 'ch_003', tags: [] },
        ],
        total: 2,
      },
    }))
    const view = renderView(api)
    const svg = await screen.findByRole('img', { name: 'graph.foreshadowing' })
    const width = Number(svg.getAttribute('width'))
    const height = Number(svg.getAttribute('height'))
    expect(width).toBeGreaterThan(400)
    expect(height).toBeGreaterThan(100)
    expect(svg.getAttribute('viewBox')).toBe(`0 0 ${width} ${height}`)
    expect(view.container.textContent).toContain('主线')
    expect(view.container.textContent).toContain('支线')
  })

  it('bounds long truth documents and supports toggling latest-chapters-first order', async () => {
    const api = makeApi()
    const longState = '## 后续章节状态增量\n\n### ch_001\n早期初到淮北。' + '\n\n' + '细节补充。'.repeat(450) + '\n\n### ch_220\n最新永和九年北伐前夕。'
    api.fetchStudioApi.mockImplementation(async () => ({
      ...CONTINUITY,
      truth: { current_state: longState, ledger: '', relationships: '' },
    }))
    const view = renderView(api)
    fireEvent.click(await screen.findByRole('button', { name: 'graph.truth' }))
    expect(await screen.findByRole('button', { name: 'graph.truth.expand' })).toBeTruthy()
    const toggle = screen.getByRole('button', { name: 'graph.truth.originalOrder' })
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'graph.truth.latestFirst' })).toBeTruthy()
    const text = view.container.textContent ?? ''
    expect(text.indexOf('ch_220')).toBeLessThan(text.indexOf('ch_001'))
  })

  it('renders the Story Pulse dashboard with rhythm bars, 5-state foreshadowing, cast radar, anti-repetition, and compression health', async () => {
    const api = makeApi()
    api.fetchStudioApi.mockImplementation(async () => ({
      ...CONTINUITY,
      story_pulse: {
        schema_version: 'openwrite.story-pulse.v1',
        latest_chapter: 'ch_228',
        next_chapter: 'ch_229',
        total_chapters: 228,
        recent_rhythm: {
          avg_words: 4320,
          avg_dialogue_ratio: 0.34,
          chapters: [
            { chapter_id: 'ch_227', title: '北岸前夜', writing_units: 4100, dialogue_ratio: 0.28, avg_sentence_len: 17.5 },
            { chapter_id: 'ch_228', title: '北岸定策', writing_units: 4540, dialogue_ratio: 0.4, avg_sentence_len: 18.2 },
          ],
        },
        anti_repetition: {
          repeated_phrases: [{ phrase: '不禁深吸一口气', count: 3, chapters: ['ch_226', 'ch_227', 'ch_228'] }],
          opening_warnings: ['近 3 章连续使用「天气/天色起手」'],
          rhythm_warnings: [],
        },
        cast_radar: {
          total_characters: 10,
          active_recent: [{ name: '刘乘', tier: 'protagonist', recent_5_hits: 5, last_chapter: 'ch_228' }],
          dormant_core: [{ name: '桓温', tier: 'core', last_chapter: 'ch_190', chapters_absent: 38 }],
        },
        foreshadowing_health: {
          must_resolve: 1,
          to_plant: 1,
          overdue: 1,
          prohibited_early: 2,
          upcoming: 3,
          resolved: 9,
          urgent_items: [{ id: 'fs_xiean_1m', category: 'must_resolve', target: 'ch_229', weight: 9 }],
        },
        compression_health: {
          window_tier: '128K+',
          context_window_tokens: 512000,
          truth_recent_window: 30,
          disk_truth_chars: 64200,
          projected_truth_chars: 14800,
          completed_sections: 9,
          compressed_sections: 9,
          completed_arcs: 1,
          compressed_arcs: 1,
        },
      },
    }))
    const view = renderView(api)
    fireEvent.click(await screen.findByRole('button', { name: /graph\.pulse/ }))
    expect(await screen.findByText('ch_228')).toBeTruthy()
    expect(view.container.textContent).toContain('北岸定策')
    expect(view.container.textContent).toContain('不禁深吸一口气')
    expect(view.container.textContent).toContain('刘乘 · 5/5')
    expect(view.container.textContent).toContain('桓温')
    expect(view.container.textContent).toContain('fs_xiean_1m')
    expect(view.container.textContent).toContain('128K+ · 30 ch')
    expect(view.container.textContent).toContain('9 / 9')
  })
})
