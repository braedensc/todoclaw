import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FeatureTour, type TourStep } from './FeatureTour'
import { MOBILE_MEDIA_QUERY } from '../../hooks/use-is-mobile'

// Anchors live on the page the tour points at — plant them before mounting the overlay, and
// sweep them between tests (they're appended outside RTL's auto-cleaned container).
function plantAnchors(...names: string[]) {
  for (const name of names) {
    const el = document.createElement('div')
    el.setAttribute('data-tour', name)
    document.body.appendChild(el)
  }
}

const anchor = (name: string) => document.querySelector<HTMLElement>(`[data-tour="${name}"]`)!

// jsdom has no scrollIntoView. This one notes what was scrolled to, where on the screen it was put
// and the scroll margin it had at that moment.
function noteScrolls() {
  const seen: { target: string; block: string; margin: string }[] = []
  document.querySelectorAll<HTMLElement>('[data-tour]').forEach((el) => {
    el.scrollIntoView = (options) => {
      const { block = '' } = options as ScrollIntoViewOptions
      seen.push({ target: el.dataset.tour!, block, margin: el.style.scrollMarginTop })
    }
  })
  return seen
}

// Nor matchMedia. This one answers the layout gate with `mobile` and the shape query from the
// size. The function it returns gives the window another size.
function stubScreen(size: { width: number; height: number; mobile: boolean }) {
  let now = size
  const tell = new Set<() => void>()
  vi.stubGlobal('matchMedia', (query: string) => {
    const list = {
      get matches() {
        if (query === MOBILE_MEDIA_QUERY) return now.mobile
        return query === '(min-aspect-ratio: 8/5)' && now.width / now.height >= 1.6
      },
      addEventListener: (_type: string, cb: (e: object) => void) => tell.add(() => cb(list)),
      removeEventListener() {},
    }
    return list
  })
  const resize = (next: typeof size) => {
    now = next
    vi.stubGlobal('innerWidth', next.width)
    vi.stubGlobal('innerHeight', next.height)
    act(() => tell.forEach((cb) => cb()))
  }
  resize(size)
  return resize
}

afterEach(() => {
  document.querySelectorAll('[data-tour]').forEach((el) => el.remove())
  vi.unstubAllGlobals()
})

const STEPS: TourStep[] = [
  { target: 'alpha', title: 'First stop', body: 'Alpha body.' },
  { target: 'ghost', title: 'Never shown', body: 'No anchor at this breakpoint.' },
  { target: 'beta', title: 'Second stop', body: 'Beta body.' },
]

describe('FeatureTour', () => {
  it('walks the available steps, silently dropping targets that are not mounted', () => {
    plantAnchors('alpha', 'beta')
    const onClose = vi.fn()
    render(<FeatureTour steps={STEPS} onClose={onClose} />)

    // 'ghost' dropped → 2 steps, starting at the first.
    expect(screen.getByText('First stop')).toBeInTheDocument()
    expect(screen.getByText('1 of 2')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('Second stop')).toBeInTheDocument()

    // Back returns; Next → Finish completes.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('First stop')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('dims the page with the scrim token, which stays dark in both themes', () => {
    plantAnchors('alpha')
    render(<FeatureTour steps={STEPS} onClose={() => {}} />)
    const spotlight = screen.getByRole('dialog').firstElementChild as HTMLElement
    expect(spotlight.style.boxShadow).toContain('rgb(var(--c-scrim) / 0.5)')
  })

  // The shape of the screen decides, never its height (ADR 2026-07-23), and only in the phone's
  // layout. A margin on a centred step would shift it.
  it.each([
    ['a computer', { width: 1280, height: 720, mobile: false }, 'center', ''],
    ['an upright phone', { width: 390, height: 844, mobile: true }, 'center', ''],
    ['a short but squarer screen', { width: 700, height: 480, mobile: true }, 'center', ''],
    ['a sideways phone', { width: 844, height: 390, mobile: true }, 'start', '8px'],
    ['a tall but phone-shaped screen', { width: 960, height: 560, mobile: true }, 'start', '8px'],
  ])('puts the target in its place on %s', (_name, size, block, margin) => {
    stubScreen(size)
    plantAnchors('alpha')
    const seen = noteScrolls()
    render(<FeatureTour steps={STEPS} onClose={() => {}} />)
    expect(seen).toEqual([{ target: 'alpha', block, margin }])
    expect(anchor('alpha').style.scrollMarginTop).toBe('')
  })

  it('points at `sidewaysTarget` on a sideways phone only', () => {
    const resize = stubScreen({ width: 390, height: 844, mobile: true })
    plantAnchors('alpha', 'beta')
    const seen = noteScrolls()
    const steps = [{ ...STEPS[0]!, sidewaysTarget: 'beta' }]
    render(<FeatureTour steps={steps} onClose={() => {}} />)
    resize({ width: 844, height: 390, mobile: true })
    resize({ width: 390, height: 844, mobile: true })
    expect(seen.map((s) => s.target)).toEqual(['alpha', 'beta', 'alpha'])
  })

  it('goes back to the target when a window changes to the other layout', () => {
    const resize = stubScreen({ width: 640, height: 720, mobile: true })
    plantAnchors('alpha')
    const seen = noteScrolls()
    render(<FeatureTour steps={STEPS} onClose={() => {}} />)
    resize({ width: 1280, height: 720, mobile: false })
    expect(seen).toHaveLength(2)
  })

  it('stays on the last step when the other layout has fewer steps', () => {
    plantAnchors('alpha', 'ghost', 'beta')
    const { rerender } = render(<FeatureTour steps={STEPS} onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('3 of 3')).toBeInTheDocument()

    rerender(<FeatureTour steps={STEPS.slice(0, 2)} onClose={() => {}} />)
    expect(screen.getByText('2 of 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Finish' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('1 of 2')).toBeInTheDocument()
  })

  it('keeps the card in the window when its target is far above it', () => {
    plantAnchors('alpha')
    anchor('alpha').getBoundingClientRect = () => new DOMRect(0, -900, 300, 200)
    render(<FeatureTour steps={STEPS} onClose={() => {}} />)
    expect((screen.getByRole('dialog').lastElementChild as HTMLElement).style.top).toBe('12px')
  })

  describe('`also` — the secondary call-out', () => {
    it('rings the named anchor alongside the spotlight, and clears it on the next step', () => {
      // The mobile bottom bar's reason for existing: a panel shows the surface, `also` says which
      // tab opens it. It must not linger onto a step that doesn't ask for one.
      plantAnchors('alpha', 'beta', 'nav-add')
      render(
        <FeatureTour
          steps={[
            { target: 'alpha', title: 'First stop', body: 'Alpha.', also: 'nav-add' },
            { target: 'beta', title: 'Second stop', body: 'Beta.' },
          ]}
          onClose={vi.fn()}
        />,
      )
      expect(screen.getByTestId('tour-also')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.queryByTestId('tour-also')).toBeNull()
    })

    it('ignores an `also` whose anchor is absent (a step shared across breakpoints)', () => {
      plantAnchors('alpha')
      render(
        <FeatureTour
          steps={[{ target: 'alpha', title: 'First stop', body: 'Alpha.', also: 'nav-add' }]}
          onClose={vi.fn()}
        />,
      )
      expect(screen.getByText('First stop')).toBeInTheDocument()
      expect(screen.queryByTestId('tour-also')).toBeNull()
    })
  })

  it('Skip tour closes without completing', () => {
    plantAnchors('alpha')
    const onClose = vi.fn()
    render(<FeatureTour steps={STEPS} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }))
    expect(onClose).toHaveBeenCalledWith(false)
  })

  it('Escape closes without completing', () => {
    plantAnchors('alpha')
    const onClose = vi.fn()
    render(<FeatureTour steps={STEPS} onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledWith(false)
  })

  it('closes immediately when no step has an anchor', () => {
    const onClose = vi.fn()
    render(<FeatureTour steps={STEPS} onClose={onClose} />)
    expect(onClose).toHaveBeenCalledWith(false)
  })
})
