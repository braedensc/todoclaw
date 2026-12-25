import { test, expect } from '@playwright/test'
// @ts-expect-error -- the fake backend is a plain .mjs file with no type declarations
import { install } from './acceptance/fake-backend.mjs'

// A narrow computer window shows the phone's layout. Made wide in one go, as maximising does, it
// swaps to the computer's layout under the open tour: another page, and one step fewer.

const NARROW = { width: 640, height: 720 }
const NARROW_STEPS = 10
const WIDE = { width: 1280, height: 720 }
// What each step is about in the wide window.
const WIDE_STEPS = [
  'app-top',
  'demo-grid',
  'demo-add',
  'demo-chat-ask',
  'demo-plan',
  'demo-chat-morning',
  'demo-chat-evening',
  'demo-habits',
  'options',
]

for (let step = 1; step <= NARROW_STEPS; step++) {
  test(`tour step ${step}: a window made wide keeps the card and its subject in sight`, async ({
    page,
    context,
  }) => {
    await install(context, { scenario: 'empty' })
    await page.setViewportSize(NARROW)
    await page.goto('/')
    await page.getByRole('button', { name: 'Take the tour' }).click()

    const dialog = page.getByRole('dialog')
    const card = dialog.locator(':scope > div').last()
    for (let i = 1; i < step; i++) await dialog.getByRole('button', { name: 'Next' }).click()
    await expect(card).toContainText(`${step} of ${NARROW_STEPS}`)

    await page.setViewportSize(WIDE)
    const now = Math.min(step, WIDE_STEPS.length) // the last step stays the last
    await expect(card).toContainText(`${now} of ${WIDE_STEPS.length}`)
    await expect(card).toBeInViewport({ ratio: 1 })
    await expect(page.locator(`[data-tour="${WIDE_STEPS[now - 1]}"]`).first()).toBeInViewport()
  })
}
