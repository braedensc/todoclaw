import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useMutationState } from '@tanstack/react-query'
import { registerReloadBlocker } from '../../lib/app-update'
import { ADD_TASK_KEY } from './add-task-key'

// Without a connection a new task is not lost, but it is only held in memory: TanStack pauses the
// insert and sends it when the connection is back. This notice says so for as long as that lasts,
// on every screen (phone, computer, full-screen board, over an open sheet). It never takes a tap,
// and it sits at the top and leaves the right-hand corner free, where the full-screen boards have
// their Exit pill (the wider desktop one from 720px).
export function WaitingAddsNotice() {
  // One entry per add that is not saved yet; true while it waits for the connection.
  const unsaved = useMutationState({
    filters: { mutationKey: ADD_TASK_KEY, status: 'pending' },
    select: (mutation) => mutation.state.isPaused,
  })
  const waiting = unsaved.filter(Boolean).length
  const hasUnsaved = unsaved.length > 0

  // The installed app reloads itself after a deploy, which would drop a task that is still on its
  // way (see lib/app-update).
  useEffect(() => {
    if (!hasUnsaved) return
    return registerReloadBlocker(() => true)
  }, [hasUnsaved])

  return createPortal(
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 top-[calc(8px+env(safe-area-inset-top,0px))] z-[110] flex pl-2 pr-[128px] [@media(min-width:720px)]:justify-center [@media(min-width:720px)]:pr-[166px]"
    >
      {waiting > 0 && (
        <span className="max-w-md rounded-2xl wide:max-w-3xl bg-ink px-4 py-2 text-center text-sm font-medium text-on-ink shadow-lg">
          No connection.{' '}
          {waiting === 1
            ? 'Your new task isn’t saved yet.'
            : `${waiting} new tasks aren’t saved yet.`}{' '}
          Keep the app open until you’re back online.
        </span>
      )}
    </div>,
    document.body,
  )
}
