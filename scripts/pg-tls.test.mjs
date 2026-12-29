import { describe, it, expect } from 'vitest'
import { Client } from 'pg'
import { encryptedUnchecked } from './pg-tls.mjs'

// What `pg` will really do with the string, not what the string looks like. No connection is made.
const tls = (url) =>
  new Client({ connectionString: encryptedUnchecked(url), ssl: { rejectUnauthorized: false } }).ssl

describe('encryptedUnchecked', () => {
  const base = 'postgres://db.example.test:5432/postgres'

  it.each([
    ['no mode in the URL', base],
    ['the mode Supabase hands out', `${base}?sslmode=require`],
    [
      'the mode after another setting',
      `${base}?application_name=x&sslmode=require&connect_timeout=5`,
    ],
  ])('keeps encryption on and accepts a self-signed certificate: %s', (_, url) => {
    expect(tls(url)).toEqual({ rejectUnauthorized: false })
  })

  it('changes nothing else in the URL', () => {
    expect(encryptedUnchecked(`${base}?sslmode=require&connect_timeout=5`)).toBe(
      `${base}?sslmode=no-verify&connect_timeout=5`,
    )
    expect(encryptedUnchecked(base)).toBe(base)
  })
})
