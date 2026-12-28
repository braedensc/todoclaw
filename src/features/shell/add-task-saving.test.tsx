import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// What a person is told while a new task is on its way: "Added" only once it is saved, a plain
// notice while it waits for the connection, and the typed words kept when the save fails. The real
// add mutation runs against a stubbed insert, so TanStack's own offline pause is what is tested.
const insert = vi.fn()
const single = vi.fn()
const list = vi.fn()

vi.mock('../../lib/supabase', () => ({
  supabase: {
    from: () => ({
      select: () => ({ is: () => ({ order: () => list() }) }),
      insert: (row: unknown) => {
        insert(row)
        return { select: () => ({ single }) }
      },
    }),
  },
}))
vi.mock('../schedule/use-user-schedule', () => ({
  useUserSchedule: () => ({
    data: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, config: {} },
  }),
}))
const addReminder = vi.fn()
vi.mock('../reminders/use-task-reminders', () => ({
  useTaskReminders: () => ({ data: new Map() }),
  useTaskReminderWrites: () => ({
    add: addReminder,
    remove: vi.fn(),
    clear: vi.fn(),
    toggle: vi.fn(),
  }),
}))

import { ToastProvider, useToast } from '../../components/use-toast'
import { createUpdateChecker } from '../../lib/app-update'
import { WaitingAddsNotice } from '../tasks/WaitingAddsNotice'
import { AddDraftsProvider } from './AddDraftsProvider'
import { MobileAddSheet } from './MobileAddSheet'
import { TaskInputWidget } from './TaskInputWidget'
import type { ChatController } from '../ai/use-chat-controller'
import type { GridApi } from '../grid/use-grid'

function saved(id = '00000000-0000-4000-8000-000000000001') {
  return {
    data: {
      id,
      user_id: '00000000-0000-4000-8000-0000000000aa',
      text: 'file taxes',
      x: 0.25,
      y: 0.75,
      due: null,
      due_time: null,
      staged: false,
      bucket: null,
      recurring: null,
      ongoing: false,
      start_date: null,
      worked_days: [],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      deleted_at: null,
      completed_at: null,
    },
    error: null,
  }
}
const failed = { data: null, error: { message: 'boom' } }

function Phone() {
  const toast = useToast()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        plus
      </button>
      <MobileAddSheet
        open={open}
        defaultQuadrant={null}
        onAdded={() => toast('Added to Schedule ✓')}
        onClose={() => setOpen(false)}
      />
    </>
  )
}

const chat = {
  items: [],
  liveItems: [],
  busy: false,
  pending: null,
  error: null,
  paused: false,
} as unknown as ChatController
const grid = { pendingTasks: [] } as unknown as GridApi

function Computer() {
  return <TaskInputWidget grid={grid} chat={chat} canPlace onOpenChat={vi.fn()} />
}

function renderApp(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AddDraftsProvider>
          {ui}
          <WaitingAddsNotice />
        </AddDraftsProvider>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

const goOffline = () => act(() => onlineManager.setOnline(false))
const goOnline = () => act(async () => onlineManager.setOnline(true))
const notice = () => screen.queryByText(/isn’t saved yet|aren’t saved yet/)

function addOnPhone(words: string) {
  fireEvent.click(screen.getByRole('button', { name: 'plus' }))
  fireEvent.change(screen.getByLabelText('Task text'), { target: { value: words } })
  fireEvent.click(screen.getByRole('button', { name: 'Schedule' }))
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
}

function typeOnComputer(words: string) {
  fireEvent.click(screen.getByRole('button', { name: /Manual/ }))
  fireEvent.change(screen.getByLabelText('Add a task'), { target: { value: words } })
}
const submitOnComputer = () =>
  act(async () => void fireEvent.submit(screen.getByLabelText('Add a task').closest('form')!))

beforeEach(() => {
  insert.mockClear()
  single.mockReset()
  list.mockReset().mockResolvedValue({ data: [], error: null })
  addReminder.mockClear()
})
afterEach(() => onlineManager.setOnline(true))

describe('adding on a phone', () => {
  it('says "Added" only once the save has worked', async () => {
    let finish: (value: unknown) => void = () => {}
    single.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    renderApp(<Phone />)

    addOnPhone('file taxes')
    await waitFor(() => expect(insert).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/Added to/)).not.toBeInTheDocument()
    expect(notice()).not.toBeInTheDocument()

    await act(async () => finish(saved()))
    expect(await screen.findByText('Added to Schedule ✓')).toBeInTheDocument()
  })

  it('says "Added" without waiting for the list to load again', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Phone />)
    await waitFor(() => expect(list).toHaveBeenCalled())
    await act(async () => {})
    list.mockReturnValue(new Promise(() => {}))

    addOnPhone('file taxes')

    expect(await screen.findByText('Added to Schedule ✓')).toBeInTheDocument()
  })

  it('without a connection says it is not saved, then saves once and says so', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Phone />)
    goOffline()

    addOnPhone('file taxes')
    expect(await screen.findByText(/Your new task isn’t saved yet/)).toHaveTextContent(
      'Keep the app open',
    )
    expect(screen.queryByText(/Added to/)).not.toBeInTheDocument()
    expect(insert).not.toHaveBeenCalled()

    await goOnline()
    expect(await screen.findByText('Added to Schedule ✓')).toBeInTheDocument()
    expect(insert).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(notice()).not.toBeInTheDocument())
  })

  it('gives every waiting task its reminder, not only the last one', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Phone />)
    goOffline()

    for (const words of ['first', 'second']) {
      fireEvent.click(screen.getByRole('button', { name: 'plus' }))
      fireEvent.change(screen.getByLabelText('Task text'), { target: { value: words } })
      fireEvent.click(screen.getByRole('button', { name: 'Schedule' }))
      fireEvent.click(screen.getByRole('button', { name: /Add schedule/ }))
      fireEvent.click(screen.getByRole('button', { name: '📅 More dates…' }))
      fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2099-01-02' } })
      fireEvent.click(screen.getByRole('button', { name: '6 PM' }))
      fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    }
    expect(await screen.findByText(/2 new tasks aren’t saved yet/)).toBeInTheDocument()

    await goOnline()
    await waitFor(() => expect(addReminder).toHaveBeenCalledTimes(2))
  })

  it('keeps the words and the choices when the save fails', async () => {
    single.mockResolvedValue(failed)
    renderApp(<Phone />)

    addOnPhone('file taxes')
    expect(await screen.findByText(/Couldn’t add that task/)).toBeInTheDocument()
    expect(screen.queryByText(/Added to/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'plus' }))
    expect(screen.getByLabelText('Task text')).toHaveValue('file taxes')
    expect(screen.getByRole('button', { name: 'Schedule' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps the schedule when the save fails', async () => {
    single.mockResolvedValue(failed)
    renderApp(<Phone />)

    fireEvent.click(screen.getByRole('button', { name: 'plus' }))
    fireEvent.change(screen.getByLabelText('Task text'), { target: { value: 'stretch' } })
    fireEvent.click(screen.getByRole('button', { name: 'Schedule' }))
    fireEvent.click(screen.getByRole('button', { name: /Add schedule/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Recurring' }))
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }))
    fireEvent.click(screen.getByRole('button', { name: '📅 More dates…' }))
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2099-01-02' } })
    fireEvent.click(screen.getByRole('button', { name: '6 PM' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await screen.findByText(/Couldn’t add that task/)

    fireEvent.click(screen.getByRole('button', { name: 'plus' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))

    await waitFor(() => expect(insert).toHaveBeenCalledTimes(2))
    expect(insert.mock.calls[1]![0]).toEqual(insert.mock.calls[0]![0])
    expect(insert.mock.calls[1]![0]).toMatchObject({ due: '2099-01-02', due_time: '18:00' })
  })

  it('a form that was given its words back and saved them opens empty next time', async () => {
    single.mockResolvedValueOnce(failed).mockResolvedValue(saved())
    renderApp(<Phone />)

    addOnPhone('file taxes')
    await screen.findByText(/Couldn’t add that task/)
    fireEvent.click(screen.getByRole('button', { name: 'plus' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await screen.findByText('Added to Schedule ✓')

    fireEvent.click(screen.getByRole('button', { name: 'plus' }))
    expect(screen.getByLabelText('Task text')).toHaveValue('')
  })
})

describe('adding on a computer', () => {
  it('without a connection keeps the words, takes one task however often Add is pressed, and says when it is saved', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Computer />)
    goOffline()

    typeOnComputer('file taxes')
    await submitOnComputer()
    await submitOnComputer()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText(/isn’t saved yet/)).toBeInTheDocument()
    expect(screen.getByLabelText('Add a task')).toHaveValue('file taxes')
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()

    await goOnline()
    expect(await screen.findByText('Task saved ✓')).toBeInTheDocument()
    expect(insert).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Add a task')).toHaveValue('')
  })

  it('does not take a second copy after the field was closed and opened while waiting', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Computer />)
    goOffline()

    typeOnComputer('file taxes')
    await submitOnComputer()
    fireEvent.click(screen.getByRole('button', { name: /BabyClaw/ }))
    fireEvent.click(screen.getByRole('button', { name: /Manual/ }))
    expect(screen.getByLabelText('Add a task')).toHaveValue('file taxes')
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    await submitOnComputer()

    await goOnline()
    await screen.findByText('Task saved ✓')
    expect(insert).toHaveBeenCalledTimes(1)
  })

  it('keeps the words when the save fails, also if the field was closed meanwhile', async () => {
    let finish: (value: unknown) => void = () => {}
    single.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    renderApp(<Computer />)

    typeOnComputer('file taxes')
    await submitOnComputer()
    fireEvent.click(screen.getByRole('button', { name: /BabyClaw/ }))
    await act(async () => finish(failed))
    fireEvent.click(screen.getByRole('button', { name: /Manual/ }))

    expect(screen.getByLabelText('Add a task')).toHaveValue('file taxes')
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled()
  })

  it('leaves words that were changed while waiting in the field', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Computer />)
    goOffline()

    typeOnComputer('file taxes')
    await submitOnComputer()
    fireEvent.change(screen.getByLabelText('Add a task'), { target: { value: 'call the bank' } })

    await goOnline()
    await screen.findByText('Task saved ✓')
    expect(screen.getByLabelText('Add a task')).toHaveValue('call the bank')
  })

  it('with a connection clears the field once saved and shows no notice', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Computer />)

    typeOnComputer('file taxes')
    await submitOnComputer()

    await waitFor(() => expect(screen.getByLabelText('Add a task')).toHaveValue(''))
    expect(notice()).not.toBeInTheDocument()
    expect(screen.queryByText('Task saved ✓')).not.toBeInTheDocument()
  })
})

/** A newer build is being served: what the installed app does when it next looks. */
function updateDue() {
  const reload = vi.fn()
  const served = `<meta name="build-sha" content="bbbbbbb">`
  const checker = () =>
    createUpdateChecker({
      currentSha: 'aaaaaaa',
      fetchFn: async () => new Response(served, { headers: { 'content-type': 'text/html' } }),
      reload,
      storage: null,
      doc: { visibilityState: 'visible', activeElement: null } as unknown as Document,
      now: () => 0,
      pageAgeMs: () => 120_000,
    })
  return { checker, reload }
}

describe('the app updating itself', () => {
  it('does not reload while a task waits to be saved', async () => {
    single.mockResolvedValue(saved())
    renderApp(<Phone />)
    const { checker, reload } = updateDue()
    goOffline()
    addOnPhone('file taxes')
    await screen.findByText(/isn’t saved yet/)

    await checker().check()
    expect(reload).not.toHaveBeenCalled()

    await goOnline()
    await waitFor(() => expect(notice()).not.toBeInTheDocument())
    await checker().check()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('does not reload while the words of a failed save are still to be shown', async () => {
    single.mockResolvedValue(failed)
    renderApp(<Phone />)
    const { checker, reload } = updateDue()

    addOnPhone('file taxes')
    await screen.findByText(/Couldn’t add that task/)
    await waitFor(() => expect(screen.queryByLabelText('Task text')).not.toBeInTheDocument())
    await checker().check()
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload while a save is on its way', async () => {
    single.mockReturnValue(new Promise(() => {}))
    renderApp(<Phone />)
    const { checker, reload } = updateDue()

    addOnPhone('file taxes')
    await waitFor(() => expect(insert).toHaveBeenCalled())

    await checker().check()
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload while a form holds the words it got back', async () => {
    single.mockResolvedValue(failed)
    renderApp(<Phone />)
    const { checker, reload } = updateDue()

    addOnPhone('file taxes')
    await screen.findByText(/Couldn’t add that task/)
    fireEvent.click(screen.getByRole('button', { name: 'plus' }))

    await checker().check()
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload over words that stayed in the field on a computer', async () => {
    single.mockResolvedValue(failed)
    renderApp(<Computer />)
    const { checker, reload } = updateDue()

    typeOnComputer('file taxes')
    await submitOnComputer()
    await screen.findByText(/Couldn't add that task/)

    await checker().check()
    expect(reload).not.toHaveBeenCalled()
  })
})
