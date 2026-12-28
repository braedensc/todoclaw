import { useEffect, type ReactNode } from 'react'
import { registerReloadBlocker } from '../../lib/app-update'
import { AddDraftsContext, useOwnDrafts } from './add-drafts'

export function AddDraftsProvider({ children }: { children: ReactNode }) {
  const drafts = useOwnDrafts()
  const { sheet } = drafts
  const typed = drafts.manual[0].text.trim() !== ''
  // Kept and typed words are only in memory: the installed app must not reload itself over them.
  useEffect(() => registerReloadBlocker(() => typed || sheet.peek() !== undefined), [typed, sheet])
  return <AddDraftsContext.Provider value={drafts}>{children}</AddDraftsContext.Provider>
}
