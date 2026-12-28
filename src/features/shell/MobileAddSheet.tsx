import { useRef } from 'react'
import { useTasks, useAddTask } from '../tasks/use-tasks'
import type { QuadrantKey } from '../../lib/quadrants'
import type { Recurring } from '../../types/task'
import { placeInQuadrant } from '../../lib/quadrant-summary'
import { BottomSheet } from '../../components/BottomSheet'
import { AddTaskForm } from './AddTaskForm'
import { useAddDrafts, type SheetDraft } from './add-drafts'
import { useToast } from '../../components/use-toast'
import { useUserSchedule } from '../schedule/use-user-schedule'
import { useTimeZone } from '../schedule/use-time-zone'
import { useTaskReminderWrites } from '../reminders/use-task-reminders'
import { effectiveReminderDefault } from '../reminders/reminder-offsets'

// MobileAddSheet — the single mobile "add a task" surface, opened by the bottom nav's "+".
// Reworked (2026-07-08 feedback): a true SLIDE-UP bottom sheet, not a full-screen takeover —
// content-sized, home stays visible behind the scrim, and it dismisses like every other sheet
// (body swipe-down / scrim tap / Escape). The keyboard does NOT auto-open: BottomSheet focuses
// the panel itself (no initialFocusRef), so typing starts only when the user taps the field.
//
// The form (AddTaskForm) produces a PLACED task: text + a quadrant (framed as "how urgent +
// important?"), plus an optional Repeats schedule (daily / weekly / every N days) — dropped at
// the quadrant's center (collision-resolved) with staged:false. Manual-only by design; the form
// carries a 🐾 tip pointing at Chat (BabyClaw) as the fastest capture path, wired here to close
// this sheet and open the chat.
//
// `defaultQuadrant` pre-selects the quadrant the user is already looking at (use-quadrant-focus).
// `onAdded` reports the destination up so App can flash the "Added to …" confirmation. It is
// called only once the task is saved; the sheet itself closes at once. If the save fails, what was
// typed is kept and fills the form the next time it opens (add-drafts).

export function MobileAddSheet({
  open,
  defaultQuadrant,
  onAdded,
  onOpenChat,
  onClose,
}: {
  open: boolean
  defaultQuadrant: QuadrantKey | null
  onAdded?: (dest: QuadrantKey) => void
  /** Opens the BabyClaw chat (the form's "fastest way to add" tip). */
  onOpenChat?: () => void
  onClose: () => void
}) {
  const { data: tasks } = useTasks()
  // "Added to …" follows the save itself, not the reload of the list.
  const addTask = useAddTask({ awaitList: false })
  const timeZone = useTimeZone()
  const reminderWrites = useTaskReminderWrites()
  const reminderDefault = effectiveReminderDefault(
    useUserSchedule().data?.config.notifications?.reminderDefaultMinutes,
  )
  const inputRef = useRef<HTMLInputElement>(null)
  const { sheet: drafts } = useAddDrafts()
  const toast = useToast()

  // Manual add → placed task. Collision-resolve the quadrant center against existing placed
  // tasks; Repeats and Due (date + optional time) ship on the same insert; a timed task with a
  // chosen reminder offset gets its reminder once the row exists (it FKs the task id) — recurring
  // tasks included (the reminder now leads each occurrence).
  const handleAdd = (
    text: string,
    dest: QuadrantKey,
    recurring: Recurring | null,
    ongoing: boolean,
    due: string | null,
    dueTime: string | null,
    reminderMinutes: number[],
    startDate: string | null,
  ) => {
    const placed = (tasks ?? []).filter((t) => !t.staged)
    const { x, y } = placeInQuadrant(dest, placed, { timeZone })
    const draft: SheetDraft = {
      text,
      quadrant: dest,
      recurring,
      ongoing,
      due,
      dueTime,
      reminderMinutes,
      startDate,
    }
    // The promise, not mutate()'s callbacks: those run only for the latest call and only while
    // mounted, and several adds can wait for the connection at once.
    addTask
      .mutateAsync({
        text,
        x,
        y,
        staged: false,
        recurring,
        ongoing,
        due,
        due_time: dueTime,
        start_date: startDate,
      })
      .then(
        (created) => {
          if (dueTime) {
            for (const m of reminderMinutes) reminderWrites.add(created.id, m)
          }
          onAdded?.(dest)
        },
        () => {
          drafts.keep(draft)
          // Takes the place of the shared mutation's notice: it says where the words went.
          toast('Couldn’t add that task. Your words will be in the add form again.', 'error')
        },
      )
    onClose()
  }

  return (
    // max-h + a scrollable body (the shared scrollable-sheet pattern, see SettingsPanel) so the
    // form fits a short LANDSCAPE viewport instead of overflowing off the top of the screen; in
    // portrait the content is shorter than the cap, so nothing scrolls and it sizes to content.
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Add a task"
      className="flex max-h-[92dvh] flex-col"
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <AddTaskForm
          defaultQuadrant={defaultQuadrant}
          onAdd={handleAdd}
          drafts={drafts}
          reminderDefault={reminderDefault}
          inputRef={inputRef}
          onOpenChat={
            onOpenChat
              ? () => {
                  onClose()
                  onOpenChat()
                }
              : undefined
          }
        />
      </div>
    </BottomSheet>
  )
}
