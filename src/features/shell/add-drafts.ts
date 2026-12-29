import { createContext, useContext, useState, type Dispatch, type SetStateAction } from 'react'
import type { QuadrantKey } from '../../lib/quadrants'
import type { Recurring } from '../../types/task'

// What somebody typed into an add form, held outside the form until the task is saved: the forms
// unmount (the sheet closes, the computer's field gives way to BabyClaw), a save can still fail
// after that. AddDraftsProvider sits around the signed-in shell, so signing out drops all of it.

/** What the phone's form sent, kept to fill the form again when the save failed. */
export interface SheetDraft {
  text: string
  quadrant: QuadrantKey
  recurring: Recurring | null
  ongoing: boolean
  due: string | null
  dueTime: string | null
  reminderMinutes: number[]
  startDate: string | null
}

export interface SheetDraftStore {
  /** The oldest failed add, if any. */
  peek: () => SheetDraft | undefined
  remove: (draft: SheetDraft) => void
  keep: (draft: SheetDraft) => void
}

/** The computer's field and its schedule chip. */
export interface ManualDraft {
  text: string
  due: string | null
  dueTime: string | null
  recurring: Recurring | null
  ongoing: boolean
  startDate: string | null
  /** null = not touched, so the default from the settings applies. */
  reminderMinutes: number[] | null
  /** On its way to the database: no second copy may be sent. */
  sending: boolean
}

export const EMPTY_MANUAL_DRAFT: ManualDraft = {
  text: '',
  due: null,
  dueTime: null,
  recurring: null,
  ongoing: false,
  startDate: null,
  reminderMinutes: null,
  sending: false,
}

interface AddDrafts {
  sheet: SheetDraftStore
  manual: [ManualDraft, Dispatch<SetStateAction<ManualDraft>>]
}

function createSheetStore(): SheetDraftStore {
  let drafts: SheetDraft[] = []
  return {
    peek: () => drafts[0],
    remove: (draft) => {
      drafts = drafts.filter((d) => d !== draft)
    },
    keep: (draft) => {
      drafts = [...drafts, draft]
    },
  }
}

export function useOwnDrafts(): AddDrafts {
  const [sheet] = useState(createSheetStore)
  const manual = useState(EMPTY_MANUAL_DRAFT)
  return { sheet, manual }
}

export const AddDraftsContext = createContext<AddDrafts | null>(null)

/** Without a provider (a form rendered alone) the drafts live as long as the caller. */
export function useAddDrafts(): AddDrafts {
  const own = useOwnDrafts()
  return useContext(AddDraftsContext) ?? own
}
