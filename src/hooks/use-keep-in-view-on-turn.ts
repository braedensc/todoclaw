import { useEffect, type RefObject } from 'react'
import { MOBILE_MEDIA_QUERY } from './use-is-mobile'

// The items open now, the one opened last at the end. `seen`: some of its title is on the screen.
const openItems: { seen: boolean }[] = []

// For the title of an item that opens in place, `active` while it is open. Turning a phone keeps the
// scroller's offset while the screen gets much shorter, so what was open in the lower part of the
// upright screen ends up below the sideways one. After a turn the title goes to the top, with the
// rest of the item under it, but only if some of the title was on the screen before: a reader who
// has gone on from it keeps their place. Of several such items only the one opened last moves the
// page: each extra scroll shifts where the next one lands.
//
// A turn is told from a resize the way RotateGridHint does it, by `screen.orientation`: resizing a
// computer window and the on-screen keyboard leave that alone. Only the mobile layout is moved, so
// a turned tablet in the desktop layout stays where it was. Without `screen.orientation` (old
// engines, jsdom) nothing moves.
export function useKeepInViewOnTurn(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const orientation = window.screen?.orientation
    const el = ref.current
    if (!active || !orientation || !el) return
    const isLandscape = () => orientation.type.startsWith('landscape')

    // The browser says when `seen` changes, which costs less than measuring on every scroll. True
    // until it first speaks, a frame from now: the reader has just opened the item.
    const self = { seen: true }
    openItems.push(self)
    const observer = new IntersectionObserver((entries) => {
      self.seen = entries.at(-1)!.isIntersecting
    })
    observer.observe(el)

    // A turn is a new width and a new orientation. Their events come in either order, and by the
    // second one the page may already lie in its new layout. The observers look at a new layout
    // only after the resize event, so their last word when the width changes is from before the
    // turn.
    let width = window.innerWidth
    let bringBack: boolean | null = null // null until the width changes
    let landscape = isLandscape()
    let frame = 0
    const onChange = () => {
      if (window.innerWidth !== width) {
        width = window.innerWidth
        bringBack = openItems.findLast((item) => item.seen) === self
      }
      if (isLandscape() === landscape || bringBack === null) return
      landscape = !landscape
      // A frame later, so the new layout is in place. scrollIntoView is absent under jsdom.
      if (bringBack)
        frame = requestAnimationFrame(() => {
          if (window.matchMedia(MOBILE_MEDIA_QUERY).matches) el.scrollIntoView?.({ block: 'start' })
        })
      bringBack = null
    }
    window.addEventListener('resize', onChange)
    orientation.addEventListener('change', onChange)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onChange)
      orientation.removeEventListener('change', onChange)
      cancelAnimationFrame(frame)
      openItems.splice(openItems.indexOf(self), 1)
    }
  }, [ref, active])
}
