import { test, expect, type Locator, type Page } from '@playwright/test'
// @ts-expect-error -- the fake backend is a plain .mjs file with no type declarations
import { install } from './acceptance/fake-backend.mjs'

// On a phone the page itself never scrolls (src/index.css), so every screen before sign-in needs a
// scrolling part of its own: a phone held sideways, or a small one held upright, is shorter than
// these screens. Only a finger counts here: scrollIntoView and the locator's tap() and click() move
// a locked page that no finger can.

const SCREENS = [
  { width: 844, height: 390 },
  { width: 667, height: 375 },
  { width: 932, height: 430 },
  // Small phones upright, in their browser.
  { width: 375, height: 553 },
  { width: 320, height: 568 },
]

/** Press where `target` is now. Unlike a locator's tap() this moves no page. */
async function press(page: Page, target: Locator) {
  const box = (await target.boundingBox())!
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
}

/** A real touch drag (positive `dy` moves the finger down), starting at x, y. */
async function drag(page: Page, x: number, y: number, dy: number) {
  const cdp = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: at === undefined ? [] : [{ x, y: at }],
    })
  await touch('touchStart', y)
  for (let step = 1; step <= 10; step++) await touch('touchMove', y + (dy * step) / 10)
  // Rest before lifting, so the page does not coast on after the finger.
  await page.waitForTimeout(100)
  await touch('touchMove', y + dy)
  await touch('touchEnd')
  await page.waitForTimeout(150)
  await cdp.detach()
}

/** Drag with a finger at `x` until the whole of `target` is on screen. */
async function dragIntoView(page: Page, target: Locator, x: number) {
  const { height } = page.viewportSize()!
  await expect(target).toBeAttached()
  for (let i = 0; i < 8; i++) {
    const box = (await target.boundingBox())!
    if (box.y >= 0 && box.y + box.height <= height) break
    const up = box.y + box.height > height
    await drag(page, x, up ? height - 60 : 60, up ? -150 : 150)
  }
  await expect(target).toBeInViewport({ ratio: 1 })
}

const PAGES = [
  {
    name: 'sign in',
    scenario: 'signed-out',
    path: '/',
    targets: (page: Page) => [
      page.getByRole('button', { name: 'Sign in' }),
      page.getByRole('button', { name: 'Forgot password?' }),
      page.getByText('Invite-only'),
      page.getByRole('button', { name: /Have an invite code/ }),
    ],
  },
  {
    name: 'redeem an invite',
    scenario: 'signed-out',
    path: '/#/redeem?code=abc',
    targets: (page: Page) => [
      page.getByRole('button', { name: 'Create account' }),
      page.getByRole('button', { name: /Back to sign in/ }),
    ],
  },
  {
    name: 'dead reset link',
    scenario: 'signed-out',
    path: '/#error=access_denied&error_code=otp_expired',
    targets: (page: Page) => [
      page.getByRole('button', { name: 'Sign in' }),
      page.getByRole('button', { name: 'Forgot password?' }),
      page.getByRole('button', { name: /Have an invite code/ }),
    ],
  },
  {
    name: 'new password',
    // A recovery link arrives already signed in.
    scenario: 'signed-in',
    path: '/#type=recovery',
    targets: (page: Page) => [
      page.getByRole('button', { name: 'Save new password' }),
      page.getByRole('button', { name: 'Cancel and sign out' }),
    ],
  },
]

test.use({ hasTouch: true, isMobile: true })

// "Forgot password?" with no address typed puts a message into the card, which pushes it down.
for (const viewport of SCREENS) {
  test(`sign in at ${viewport.width}x${viewport.height}: still all in reach with the message showing`, async ({
    page,
    context,
  }) => {
    await install(context, { scenario: 'signed-out' })
    await page.setViewportSize(viewport)
    await page.goto('/')

    const forgot = page.getByRole('button', { name: 'Forgot password?' })
    await dragIntoView(page, forgot, viewport.width / 2)
    await press(page, forgot)
    await expect(page.getByText(/Enter your email address first/)).toBeAttached()

    for (const target of PAGES[0]!.targets(page)) {
      await dragIntoView(page, target, viewport.width / 2)
    }
  })

  for (const { name, scenario, path, targets } of PAGES) {
    test(`${name} at ${viewport.width}x${viewport.height}: a finger reaches everything`, async ({
      page,
      context,
    }) => {
      await install(context, { scenario })
      await page.setViewportSize(viewport)
      await page.goto(path)

      // Down the middle of the screen, then back up to the title.
      for (const target of targets(page)) await dragIntoView(page, target, viewport.width / 2)
      const title = page.getByRole('heading', { name: 'TodoClaw' })
      await dragIntoView(page, title, viewport.width / 2)

      // A thumb beside the centred column scrolls too.
      await dragIntoView(page, targets(page).at(-1)!, 12)
    })
  }
}
