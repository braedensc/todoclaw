import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

// The real hooks over a stand-in for the one table they touch. What matters here is the WRITE: a save
// replaces the whole `config`, so it may only go out once the stored one has been read.
const load = vi.fn()
const upsert = vi.fn()
vi.mock('../../lib/supabase', () => ({
  supabase: {
    from: () => ({ select: () => ({ maybeSingle: () => load() }), upsert }),
  },
}))
vi.mock('../notifications/use-push-subscription', () => ({
  usePushSubscription: () => ({
    supported: true,
    busy: false,
    error: null,
    setupFailed: false,
    subscribe: () => Promise.resolve(true),
  }),
}))

import { useOnboardingMirror } from '../onboarding/use-onboarding-mirror'
import { useEnableNotifications } from '../notifications/use-enable-notifications'
import { useSaveScheduleConfig, useUserSchedule } from './use-user-schedule'

const STORED = {
  user_id: '00000000-0000-4000-8000-000000000001',
  timezone: 'America/New_York',
  config: { location: 'Atlanta, GA', planNotes: 'Mornings only.' },
  created_at: '2026-01-01T00:00:00+00:00',
  updated_at: '2026-01-01T00:00:00+00:00',
}
const row = (data: unknown) => Promise.resolve({ data, error: null })
const refused = () => Promise.resolve({ data: null, error: new Error('402: restricted') })

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return renderHook(
    () => ({
      schedule: useUserSchedule(),
      save: useSaveScheduleConfig(),
      mirror: useOnboardingMirror(),
      notifications: useEnableNotifications(),
    }),
    { wrapper },
  )
}

beforeEach(() => {
  load.mockReset()
  upsert.mockReset()
  upsert.mockResolvedValue({ error: null })
  onlineManager.setOnline(true)
})

describe('saving the schedule row', () => {
  it('refuses to save after a failed load, whoever asks', async () => {
    load.mockImplementation(refused)
    const { result } = setup()
    await waitFor(() => expect(result.current.schedule.isError).toBe(true))

    await act(async () => {
      await expect(
        result.current.save.mutateAsync({ config: {}, timezone: 'Europe/Berlin' }),
      ).rejects.toThrow('have not loaded')
      // The setup guide's card, the end of the tour, and the card's notifications button.
      result.current.mirror.markSetupDismissed()
      result.current.mirror.markTourSeen()
      expect(await result.current.notifications.enable()).toBe(false)
    })
    expect(upsert).not.toHaveBeenCalled()
    // The button must not look as if it had worked.
    await waitFor(() => expect(result.current.notifications.error).toMatch(/could not save/i))
  })

  it('refuses while the row is still loading', async () => {
    load.mockImplementation(() => new Promise(() => {}))
    const { result } = setup()
    await act(async () => {
      await expect(
        result.current.save.mutateAsync({ config: {}, timezone: 'Europe/Berlin' }),
      ).rejects.toThrow('have not loaded')
    })
    expect(upsert).not.toHaveBeenCalled()
  })

  it('refuses a save made offline, instead of sending it after reconnecting', async () => {
    load.mockImplementation(() => row(STORED))
    onlineManager.setOnline(false)
    const { result } = setup()
    await act(async () => result.current.mirror.markSetupDismissed())
    await act(async () => onlineManager.setOnline(true))
    await waitFor(() => expect(result.current.schedule.data?.config).toEqual(STORED.config))
    expect(upsert).not.toHaveBeenCalled()
  })

  it('saves on top of the stored settings once they have loaded', async () => {
    load.mockImplementation(() => row(STORED))
    const { result } = setup()
    await waitFor(() => expect(result.current.schedule.isSuccess).toBe(true))
    await act(async () => result.current.mirror.markSetupDismissed())
    await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1))
    expect(upsert.mock.calls[0]![0]).toEqual({
      timezone: 'America/New_York',
      config: { ...STORED.config, onboarding: { setupDismissed: true } },
    })
  })

  it('still saves for a new account that has no row yet', async () => {
    load.mockImplementation(() => row(null))
    const { result } = setup()
    await waitFor(() => expect(result.current.schedule.isSuccess).toBe(true))
    await act(async () => {
      await result.current.save.mutateAsync({
        config: { location: 'Denver, CO' },
        timezone: 'America/Denver',
      })
    })
    expect(upsert.mock.calls[0]![0]).toEqual({
      timezone: 'America/Denver',
      config: { location: 'Denver, CO' },
    })
  })
})
