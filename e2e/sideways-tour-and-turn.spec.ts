import { test, expect, type Locator, type Page } from '@playwright/test'
// @ts-expect-error -- the fake backend is a plain .mjs file with no type declarations
import { install } from './acceptance/fake-backend.mjs'

// Two things that went wrong on a phone held sideways, where the screen is very short: the tour's
// card sat on the thing it was describing, and turning the phone left an open task below the screen.
// The other tests hold the other side: a turn moves nothing when no task is open or its title was
// scrolled away, and neither does a resized computer window or a turned tablet.

const PHONES = [
  { upright: { width: 390, height: 844 }, sideways: { width: 844, height: 390 } },
  { upright: { width: 375, height: 667 }, sideways: { width: 667, height: 375 } },
  { upright: { width: 430, height: 932 }, sideways: { width: 932, height: 430 } },
]

// Every step of the phone tour: its title, what it asks the reader to look at, and whether all of
// that fits above the card on a sideways screen.
const STEPS = [
  ['Welcome to TodoClaw', 'app-top', 'whole'],
  ['Sorted by what matters', 'demo-grid', 'top'],
  ['Or the quick overview', 'demo-matrix', 'top'],
  ['Three kinds of task', 'task-type', 'whole'],
  ['Chat runs the whole app', 'demo-chat-ask', 'top'],
  ['One tap plans your day', 'demo-plan', 'top'],
  ['The plan comes to you', 'demo-chat-morning', 'top'],
  ['Evenings close the loop', 'demo-chat-evening', 'top'],
  ['Daily habits', 'demo-habits', 'whole'],
  ['Done and Settings', 'options', 'whole'],
] as const

const PAD = 8 // FeatureTour's gap between a subject and the top of the screen
const STRIP = 100 // px of a tall subject that must stay above the card

/** Whether two elements share any screen area. */
async function overlap(a: Locator, b: Locator) {
  const [p, q] = [(await a.boundingBox())!, (await b.boundingBox())!]
  return p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height
}

/** The titles in the phone's "Do Now" list; tapping one opens its task. */
async function openList(page: Page, viewport: { width: number; height: number }) {
  await install(page.context(), { scenario: 'signed-in' })
  await page.setViewportSize(viewport)
  await page.goto('/')
  await page.getByRole('button', { name: /^Do Now/ }).tap()
  return page.locator('li button[title*="double-click"]')
}

/** The whole of a task in that list, with its details if it is open. */
const taskOf = (title: Locator) => title.locator('xpath=ancestor::li')

test.use({ hasTouch: true, isMobile: true })

// The shortest common sideways screen: here the switch shows only because the card is compact.
test('tour at 640x360: the type switch is above the card', async ({ page, context }) => {
  await install(context, { scenario: 'empty' })
  await page.setViewportSize({ width: 640, height: 360 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Take the tour' }).tap()

  const dialog = page.getByRole('dialog')
  for (let i = 0; i < 3; i++) await dialog.getByRole('button', { name: 'Next' }).tap()
  await expect(dialog.getByRole('heading')).toHaveText('Three kinds of task')

  const typeSwitch = page.locator('[data-tour="task-type"]')
  await expect(typeSwitch).toBeInViewport({ ratio: 1 })
  await expect.poll(() => overlap(dialog.locator(':scope > div').last(), typeSwitch)).toBe(false)
})

// Such a phone tells the page how much of each edge its camera and its home bar take up.
test('tour beside a camera: the card keeps clear of it and of the home bar', async ({
  page,
  context,
}) => {
  const [width, height] = [852, 393]
  const insets = { left: 59, right: 59, bottom: 21 }
  await install(context, { scenario: 'empty' })
  await page.setViewportSize({ width, height })
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets })
  await page.goto('/')
  await page.getByRole('button', { name: 'Take the tour' }).tap()

  const dialog = page.getByRole('dialog')
  const card = dialog.locator(':scope > div').last()
  for (const [step] of STEPS) {
    await expect(dialog.getByRole('heading')).toHaveText(step)
    const box = (await card.boundingBox())!
    expect(box.x, step).toBeGreaterThanOrEqual(insets.left)
    expect(box.x + box.width, step).toBeLessThanOrEqual(width - insets.right)
    expect(box.y + box.height, step).toBeLessThanOrEqual(height - insets.bottom)
    // The home bar pushes the bottom bar up, and with it the tab these two are about.
    if (step === 'Three kinds of task' || step === 'Chat runs the whole app') {
      await expect
        .poll(() => overlap(card, page.getByTestId('tour-also')), { message: step })
        .toBe(false)
    }
    if (step !== 'Done and Settings') await dialog.getByRole('button', { name: 'Next' }).tap()
  }
})

for (const { upright, sideways } of PHONES) {
  const size = `${sideways.width}x${sideways.height}`

  test(`tour at ${size}: the card leaves each step's subject showing`, async ({
    page,
    context,
  }) => {
    await install(context, { scenario: 'empty' })
    await page.setViewportSize(sideways)
    await page.goto('/')
    await page.getByRole('button', { name: 'Take the tour' }).tap()

    const dialog = page.getByRole('dialog')
    const title = dialog.getByRole('heading')
    const card = dialog.locator(':scope > div').last()

    for (const [step, anchor, fit] of STEPS) {
      await expect(title).toHaveText(step)
      const subject = page.locator(`[data-tour="${anchor}"]`).first()
      if (fit === 'whole') {
        await expect(subject, step).toBeInViewport({ ratio: 1 })
        await expect.poll(() => overlap(card, subject), { message: step }).toBe(false)
      } else {
        // Too tall for that: it starts at the top, with a good strip of it above the card.
        await expect
          .poll(async () => (await subject.boundingBox())!.y, { message: step })
          .toBeLessThanOrEqual(PAD + 1) // boxes come in fractions of a pixel
        const top = (await subject.boundingBox())!.y
        expect(top, step).toBeGreaterThanOrEqual(0)
        expect((await card.boundingBox())!.y - top, step).toBeGreaterThanOrEqual(STRIP)
      }
      // These two also ring a tab in the bottom bar, which the card must leave showing.
      if (step === 'Three kinds of task' || step === 'Chat runs the whole app') {
        await expect
          .poll(() => overlap(card, page.getByTestId('tour-also')), { message: step })
          .toBe(false)
      }
      // Turning the phone during a step places it again.
      if (step === 'Three kinds of task' || step === 'Daily habits') {
        await page.setViewportSize(upright)
        // Turn back only once the card has taken its upright place, 12px from the sides and 104px
        // above the bottom edge. A turn and back within one frame is something no person can do, and
        // the tour may not see it.
        await expect
          .poll(
            async () => {
              const box = (await card.boundingBox())!
              const right = upright.width - box.x - box.width
              const bottom = upright.height - box.y - box.height
              return [box.x, right, bottom].map(Math.round)
            },
            { message: step },
          )
          .toEqual([12, 12, 104])
        await page.setViewportSize(sideways)
        await expect(subject, step).toBeInViewport({ ratio: 1 })
        await expect.poll(() => overlap(card, subject), { message: step }).toBe(false)
      }
      if (step !== 'Done and Settings') await dialog.getByRole('button', { name: 'Next' }).tap()
    }
  })

  test(`turn to ${size}: the open task is still on screen`, async ({ page }) => {
    const title = (await openList(page, upright)).last()
    await title.tap()
    await expect(title).toHaveAttribute('aria-expanded', 'true')
    // Lower down than the sideways screen is tall, or the turn proves nothing.
    expect((await title.boundingBox())!.y).toBeGreaterThan(sideways.height)

    await page.setViewportSize(sideways)
    await expect(title).toBeInViewport({ ratio: 1 })
  })

  test(`turn to ${size}: of two open tasks it is the one being read`, async ({ page }) => {
    const titles = await openList(page, upright)
    // The first task is the one opened last. Scroll until only the end of it shows, with the
    // second one under it.
    await titles.nth(1).tap()
    await titles.nth(0).tap()
    const topOfSecond = async () => (await taskOf(titles.nth(1)).boundingBox())!.y
    await page.mouse.wheel(0, (await topOfSecond()) - 40)
    await expect.poll(async () => Math.round(await topOfSecond())).toBe(40)
    await expect(taskOf(titles.nth(0))).toBeInViewport()

    await page.setViewportSize(sideways)
    await expect.poll(topOfSecond).toBeCloseTo(0, -1) // at the top, give or take its border
  })

  test(`turn to ${size}: an open task that was scrolled away stays away`, async ({ page }) => {
    const titles = await openList(page, upright)
    // The first task is the one opened last. With two open there is enough to scroll through.
    await titles.nth(1).tap()
    await titles.nth(0).tap()
    await titles.last().scrollIntoViewIfNeeded()
    await expect(taskOf(titles.nth(0))).not.toBeInViewport()

    await page.setViewportSize(sideways)
    await page.waitForTimeout(500) // nothing to wait for: the check is that nothing comes back
    await expect(taskOf(titles.nth(0))).not.toBeInViewport()
    await expect(taskOf(titles.nth(1))).toBeInViewport()
  })

  test(`turn to ${size}: with no task open the page stays where it was`, async ({ page }) => {
    const titles = await openList(page, upright)
    await titles.last().scrollIntoViewIfNeeded()
    const top = (await taskOf(titles.first()).boundingBox())!.y

    await page.setViewportSize(sideways)
    await page.waitForTimeout(500)
    expect((await taskOf(titles.first()).boundingBox())!.y).toBeCloseTo(top, 0)
    // Or the check proves nothing: a task that was on the screen has to be below the new one.
    await expect(titles.last()).not.toBeInViewport()
  })
}

// Both of these change width and swap the longer side, as a turned phone does, in the desktop
// layout. The page has to stay where the reader left it.
const NOT_A_PHONE = [
  {
    name: 'a computer window put on half the screen',
    device: { hasTouch: false, isMobile: false },
    from: { width: 1440, height: 800 },
    to: { width: 720, height: 800 },
  },
  {
    name: 'a turned tablet',
    device: { hasTouch: true, isMobile: true },
    from: { width: 820, height: 1180 },
    to: { width: 1180, height: 820 },
  },
]

for (const { name, device, from, to } of NOT_A_PHONE) {
  test.describe(name, () => {
    test.use(device)

    test('leaves the page where it was, with a task open', async ({ page, context }) => {
      await install(context, { scenario: 'signed-in' })
      await page.setViewportSize(from)
      await page.goto('/')
      await page.getByRole('button', { name: /List/ }).first().click()

      const row = page.locator('li button[title*="double-click"]').first()
      await row.click()
      await expect(row).toHaveAttribute('aria-expanded', 'true')
      // As strings: the browser tests are type-checked without the DOM's names.
      await page.evaluate('window.scrollTo(0, 0)')

      await page.setViewportSize(to)
      await page.waitForTimeout(500) // nothing to wait for: the check is that nothing moves
      expect(await page.evaluate('window.scrollY')).toBe(0)
      // Or the check proves nothing: the open task has to be below the new screen.
      expect((await row.boundingBox())!.y).toBeGreaterThan(to.height)
    })
  })
}
