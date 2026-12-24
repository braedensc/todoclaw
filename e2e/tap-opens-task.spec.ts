import { test, expect, type Page } from '@playwright/test'
// @ts-expect-error -- the fake backend is a plain .mjs script with no type declarations
import { install, makeFixtures } from './acceptance/fake-backend.mjs'

// The phone's full-screen board under a REAL finger (page.touchscreen / CDP touch events). A mouse
// click can't show this: after a touch the browser sends its own `click` to whatever is under the
// finger by then, which was the just-opened sheet (TOD-217). jsdom synthesizes no such click.

test.use({ hasTouch: true, isMobile: true, serviceWorkers: 'block' })

const SIZES = [
  { name: 'upright', viewport: { width: 390, height: 844 } },
  { name: 'sideways', viewport: { width: 844, height: 390 } },
]
// One high on the board and two low. Upright, the sheet opens below all three; sideways it covers
// the two low ones.
const TASKS = ['Finish quarterly report', 'Pick up dry cleaning', 'Water the plants']

// Long enough for the trailing click to have arrived and closed (or pressed) anything.
const SETTLE_MS = 500

async function openBoard(page: Page, beforeLoad?: () => Promise<unknown>) {
  await install(page.context(), { scenario: 'signed-in' })
  await beforeLoad?.()
  await page.goto('/')
  await page.getByRole('button', { name: /More/ }).last().tap()
  await page.getByRole('button', { name: /Grid view/ }).tap()
  await expect(page.getByTestId('touch-grid-canvas')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

async function centre(page: Page, title: string) {
  const box = await page.getByTitle(title, { exact: true }).boundingBox()
  if (!box) throw new Error(`no chip for ${title}`)
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** A real finger: down, (optionally) held still, moved in ten steps, lifted. */
async function drag(
  page: Page,
  from: { x: number; y: number },
  by: { x: number; y: number },
  holdMs = 0,
) {
  const cdp = await page.context().newCDPSession(page)
  const touch = (
    type: 'touchStart' | 'touchMove' | 'touchEnd',
    touchPoints: { x: number; y: number }[],
  ) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
  await touch('touchStart', [from])
  if (holdMs) await page.waitForTimeout(holdMs)
  for (let step = 1; step <= 10; step++) {
    await touch('touchMove', [{ x: from.x + (by.x * step) / 10, y: from.y + (by.y * step) / 10 }])
  }
  await touch('touchEnd', [])
}

async function tapTask(page: Page, title: string) {
  const { x, y } = await centre(page, title)
  await page.touchscreen.tap(x, y)
  await page.waitForTimeout(SETTLE_MS)
}

async function expectSheet(page: Page, title: string) {
  await expect(page.getByRole('dialog', { name: `Task: ${title}` })).toBeVisible()
}

for (const size of SIZES) {
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test.describe(`${size.name}, motion: ${reducedMotion}`, () => {
      // Reduced motion skips the slide-up, so the sheet is at its full height at once.
      test.use({ viewport: size.viewport, contextOptions: { reducedMotion } })

      for (const title of TASKS) {
        test(`a finger tap opens "${title}" and the sheet stays`, async ({ page }) => {
          await openBoard(page)
          await tapTask(page, title)
          await expectSheet(page, title)
          // The rename box is shut: the trailing click did not press the task's name in the sheet.
          await expect(page.getByRole('textbox')).toHaveCount(0)
        })
      }
    })
  }
}

test.describe('upright', () => {
  test.use({ viewport: SIZES[0]!.viewport })
  const title = TASKS[0]!

  test('a finger tap on a paused task opens its sheet', async ({ page }) => {
    await openBoard(page)
    await tapTask(page, 'Renew passport')
    await expectSheet(page, 'Renew passport')
  })

  test('a tap on the dimmed background closes the sheet', async ({ page }) => {
    await openBoard(page)
    await tapTask(page, title)
    await expectSheet(page, title)
    await page.touchscreen.tap(20, 20)
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  test('Escape closes the sheet', async ({ page }) => {
    await openBoard(page)
    await tapTask(page, title)
    await expectSheet(page, title)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  test('pulling the sheet down closes it', async ({ page }) => {
    await openBoard(page)
    await tapTask(page, title)
    await expectSheet(page, title)
    const box = await page.getByTestId('sheet-grabber').boundingBox()
    if (!box) throw new Error('no grabber')
    await drag(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, { x: 0, y: 300 })
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  test('holding then dragging a task saves its new place and opens nothing', async ({ page }) => {
    await openBoard(page)
    const saved = page.waitForRequest(
      (request) => request.method() === 'PATCH' && request.url().includes('/rest/v1/tasks'),
    )
    // Held past HOLD_MS, then moved.
    await drag(page, await centre(page, title), { x: -150, y: 300 }, 700)
    const patch = (await saved).postDataJSON() as { x: number; y: number }
    expect(patch.x).toBeLessThan(0.6) // dragged left from 0.82
    expect(patch.y).toBeLessThan(0.7) // and down from 0.86
    await page.waitForTimeout(SETTLE_MS)
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })
})

// The same spot twice: the first tap opens the sheet and the second lands on whatever appeared
// there. The task is moved to where the sheet's "Done" button comes up.
const DOUBLE_TAPS = [
  { size: SIZES[0]!, at: { x: 0.18, y: 0.09 } },
  { size: SIZES[1]!, at: { x: 0.32, y: 0.18 } },
]
const LOW_TASK = 'Reorganize the bookshelf'
const GAP_MS = 150

for (const { size, at } of DOUBLE_TAPS) {
  test.describe(`${size.name}, quick double tap`, () => {
    test.use({ viewport: size.viewport })

    test('leaves the sheet open and the task not done; a later tap on Done works', async ({
      page,
    }) => {
      // Registered after the fake backend, so it answers first: the same tasks, one moved.
      const tasks = (makeFixtures().tables.tasks as { text: string }[]).map((t) =>
        t.text === LOW_TASK ? { ...t, ...at } : t,
      )
      await openBoard(page, () =>
        page.route('**/rest/v1/tasks*', (route) =>
          route.request().method() === 'GET'
            ? route.fulfill({ json: tasks, headers: { 'access-control-allow-origin': '*' } })
            : route.fallback(),
        ),
      )
      const writes: string[] = []
      page.on('request', (r) => {
        if (['POST', 'PATCH', 'DELETE'].includes(r.method())) writes.push(r.url())
      })

      const spot = await centre(page, LOW_TASK)
      await page.touchscreen.tap(spot.x, spot.y)
      await page.waitForTimeout(GAP_MS)
      await page.touchscreen.tap(spot.x, spot.y)
      await page.waitForTimeout(SETTLE_MS)

      await expectSheet(page, LOW_TASK)
      expect(writes).toEqual([])
      // The spot really is on "Done" — otherwise the second tap proved nothing.
      const done = page.getByRole('button', { name: '✓ Done' })
      const box = (await done.boundingBox())!
      expect(spot.x).toBeGreaterThan(box.x)
      expect(spot.x).toBeLessThan(box.x + box.width)
      expect(spot.y).toBeGreaterThan(box.y)
      expect(spot.y).toBeLessThan(box.y + box.height)

      await page.touchscreen.tap(spot.x, spot.y)
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect.poll(() => writes.some((u) => u.includes('/rpc/set_task_done'))).toBe(true)
    })
  })
}

// A task high on the board stays outside the sheet, so the second tap lands on the dimmed
// background, which closes the sheet on a tap.
for (const size of SIZES) {
  test.describe(`${size.name}, quick double tap beside the sheet`, () => {
    test.use({ viewport: size.viewport })

    test('leaves the sheet open', async ({ page }) => {
      await openBoard(page)
      const title = TASKS[0]!
      const spot = await centre(page, title)
      await page.touchscreen.tap(spot.x, spot.y)
      await page.waitForTimeout(GAP_MS)
      await page.touchscreen.tap(spot.x, spot.y)
      await page.waitForTimeout(SETTLE_MS)

      await expectSheet(page, title)
      // The spot really is outside the sheet, on the background — otherwise the second tap
      // proved nothing.
      const box = (await page.getByRole('dialog').boundingBox())!
      const inSheet =
        spot.x >= box.x &&
        spot.x <= box.x + box.width &&
        spot.y >= box.y &&
        spot.y <= box.y + box.height
      expect(inSheet).toBe(false)
    })
  })
}

// The same double tap through a stack of tasks: the first tap picks the bottom row of the list, and
// the second lands where that task's "Done" button comes up.
for (const size of SIZES) {
  test.describe(`${size.name}, quick double tap in a stack`, () => {
    test.use({ viewport: size.viewport })

    test('leaves the sheet open and the task not done', async ({ page }) => {
      await openBoard(page)
      const writes: string[] = []
      page.on('request', (r) => {
        if (['POST', 'PATCH', 'DELETE'].includes(r.method())) writes.push(r.url())
      })

      await page.getByTestId('cluster-bubble').getByRole('button').tap()
      const row = page
        .getByRole('dialog', { name: '2 tasks here' })
        .locator('[data-task-id]')
        .last()
      await page.waitForTimeout(SETTLE_MS) // the list slides up; measure it once it has landed
      const rowBox = (await row.boundingBox())!
      const title = (await row.locator('span').first().innerText()).trim()
      // High in the row and at its left: the part that "Done" will cover.
      const spot = { x: rowBox.x + 40, y: rowBox.y + 12 }
      await page.touchscreen.tap(spot.x, spot.y)
      await page.waitForTimeout(GAP_MS)
      await page.touchscreen.tap(spot.x, spot.y)
      await page.waitForTimeout(SETTLE_MS)

      expect(writes).toEqual([])
      await expectSheet(page, title)
      // The spot really is on "Done" — otherwise the second tap proved nothing.
      const box = (await page.getByRole('button', { name: '✓ Done' }).boundingBox())!
      expect(spot.x).toBeGreaterThan(box.x)
      expect(spot.x).toBeLessThan(box.x + box.width)
      expect(spot.y).toBeGreaterThan(box.y)
      expect(spot.y).toBeLessThan(box.y + box.height)
    })
  })
}
