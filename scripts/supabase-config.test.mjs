import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// The mail catcher's section has two names, and each is refused by a Supabase CLI in use here:
// 3.0.0 refuses [inbucket], 2.107.0 refuses [local_smtp]. The defaults need neither.

const config = readFileSync(resolve(process.cwd(), 'supabase/config.toml'), 'utf8')

describe('supabase/config.toml', () => {
  it('has neither an [inbucket] nor a [local_smtp] section', () => {
    expect(config).not.toMatch(/^\s*\[\s*(inbucket|local_smtp)\s*\]/m)
  })
})
