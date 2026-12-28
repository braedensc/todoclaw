import { useEffect, type ReactNode } from 'react'
import { registerReloadBlocker } from '../../lib/app-update'
import { AddDraftsContext, useOwnDrafts } from './add-drafts'

export function AddDraftsProvider({ children }: { children: ReactNode }) {
  const drafts = useOwnDrafts()
  const { sheet } = drafts
  // Kept words are only in memory: the installed app must not reload itself over them.
  useEffect(() => registerReloadBlocker(() => sheet.peek() !== undefined), [sheet])
  return <AddDraftsContext.Provider value={drafts}>{children}</AddDraftsContext.Provider>
}
