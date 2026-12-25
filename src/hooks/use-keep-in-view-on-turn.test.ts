import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useKeepInViewOnTurn } from './use-keep-in-view-on-turn'
import { MOBILE_MEDIA_QUERY } from './use-is-mobile'

// jsdom has no screen.orientation, matchMedia or IntersectionObserver, so all three are stood in
// for here, and so are the animation frames, to run them by hand.
const orientation = Object.assign(new EventTarget(), { type: 'portrait-primary' })
const watched = new Map<Element, (entries: { isIntersecting: boolean }[]) => void>()
const frames = new Map<number, () => void>()
let mobile = true

function openItem() {
  const el = document.createElement('div')
  const scrollIntoView = vi.fn()
  el.scrollIntoView = scrollIntoView
  const ref = { current: el }
  const { unmount: close } = renderHook(() => useKeepInViewOnTurn(ref, true))
  return { el, scrollIntoView, close }
}

/** The observer's word on whether any of the title is on the screen. The newest comes last. */
function look(el: Element, onScreen: boolean) {
  watched.get(el)?.([{ isIntersecting: !onScreen }, { isIntersecting: onScreen }])
}

function resize(width: number) {
  vi.stubGlobal('innerWidth', width)
  window.dispatchEvent(new Event('resize'))
}

function reorient(type: string) {
  orientation.type = type
  orientation.dispatchEvent(new Event('change'))
}

function nextFrame() {
  frames.forEach((run) => run())
  frames.clear()
}

const UPRIGHT = [390, 'portrait-primary'] as const
const SIDEWAYS = [844, 'landscape-secondary'] as const // the browser tests turn it to the other side
type Turn = (el: Element, to: typeof UPRIGHT | typeof SIDEWAYS) => void

// How a turn can reach the page. Each time the title is off the new screen, and the observer says so
// once the resize event is past.
const sizeFirst: Turn = (el, [width, type]) => {
  resize(width)
  look(el, false)
  reorient(type)
}
const orientationFirst: Turn = (el, [width, type]) => {
  reorient(type)
  resize(width)
  look(el, false)
}
const orientationFirstInTheNewLayout: Turn = (el, to) => {
  vi.stubGlobal('innerWidth', to[0])
  orientationFirst(el, to)
}

describe('useKeepInViewOnTurn', () => {
  beforeEach(() => {
    mobile = true
    watched.clear()
    frames.clear()
    orientation.type = 'portrait-primary'
    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: orientation })
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: mobile && query === MOBILE_MEDIA_QUERY,
    }))
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
      frames.set(frames.size + 1, run)
      return frames.size
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    vi.stubGlobal('IntersectionObserver', function (tell: () => void) {
      let target: Element
      return {
        observe(el: Element) {
          target = el
          watched.set(el, tell)
        },
        disconnect: () => watched.delete(target),
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    Reflect.deleteProperty(window.screen, 'orientation')
  })

  describe.each([
    ['the new size comes first', sizeFirst],
    ['the new orientation comes first', orientationFirst],
    ['the new orientation comes first, in the new layout', orientationFirstInTheNewLayout],
  ])('when %s', (_name, turn) => {
    it('puts a title that was on the screen at the top, both ways', () => {
      const { el, scrollIntoView } = openItem()
      turn(el, SIDEWAYS)
      expect(scrollIntoView).not.toHaveBeenCalled() // the new layout takes a frame
      nextFrame()
      expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'start' })

      look(el, true)
      turn(el, UPRIGHT)
      nextFrame()
      expect(scrollIntoView).toHaveBeenCalledTimes(2)
    })

    it('leaves alone what the reader has scrolled away from', () => {
      const { el, scrollIntoView } = openItem()
      look(el, false)
      turn(el, SIDEWAYS)
      nextFrame()
      expect(scrollIntoView).not.toHaveBeenCalled()

      // Scrolled back to, turned, scrolled away from again: each turn is judged anew.
      look(el, true)
      turn(el, UPRIGHT)
      nextFrame()
      expect(scrollIntoView).toHaveBeenCalledOnce()
      look(el, true)
      look(el, false)
      turn(el, SIDEWAYS)
      nextFrame()
      expect(scrollIntoView).toHaveBeenCalledOnce()
    })
  })

  it('leaves the scroll alone on a resize with no turn (a window, or the keyboard)', () => {
    const { el, scrollIntoView } = openItem()
    for (const width of [1440, 720, 720]) {
      resize(width)
      look(el, false)
      look(el, true)
    }
    nextFrame()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('leaves the scroll alone when a phone is flipped end over end', () => {
    const { el, scrollIntoView } = openItem()
    sizeFirst(el, SIDEWAYS)
    nextFrame()
    scrollIntoView.mockClear()
    reorient('landscape-primary')
    nextFrame()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('leaves the scroll alone after a turn in the desktop layout (a tablet)', () => {
    mobile = false
    const { el, scrollIntoView } = openItem()
    sizeFirst(el, SIDEWAYS)
    nextFrame()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('moves for one item only: of those on the screen, the one opened last', () => {
    const earlier = openItem()
    const later = openItem()
    const moves = () => [earlier, later].map((item) => item.scrollIntoView.mock.calls.length)
    sizeFirst(later.el, SIDEWAYS)
    nextFrame()
    expect(moves()).toEqual([0, 1])

    // The reader has gone back to the earlier one.
    look(later.el, false)
    sizeFirst(earlier.el, UPRIGHT)
    nextFrame()
    expect(moves()).toEqual([1, 1])

    // One that has been closed no longer counts.
    look(earlier.el, true)
    look(later.el, true)
    later.close()
    sizeFirst(earlier.el, SIDEWAYS)
    nextFrame()
    expect(moves()).toEqual([2, 1])
  })

  it('does nothing while inactive', () => {
    const { el, scrollIntoView, close } = openItem()
    close()
    const ref = { current: el }
    renderHook(() => useKeepInViewOnTurn(ref, false))
    sizeFirst(el, SIDEWAYS)
    nextFrame()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('leaves nothing behind once closed', () => {
    const targets = [window, orientation]
    const added = targets.map((target) => vi.spyOn(target, 'addEventListener'))
    const removed = targets.map((target) => vi.spyOn(target, 'removeEventListener'))
    const { el, close } = openItem()
    sizeFirst(el, SIDEWAYS)
    expect(frames.size).toBe(1)

    close()
    expect(frames.size).toBe(0)
    expect(watched.size).toBe(0)
    added.forEach((spy, i) => {
      expect(spy).toHaveBeenCalledOnce()
      expect(removed[i]!.mock.calls).toEqual(spy.mock.calls)
    })
  })
})
