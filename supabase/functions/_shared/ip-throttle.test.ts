// Tests for ipThrottleOk — the pre-auth per-IP guard must fail open and honor the RPC's verdict.
// Run: deno test --no-check supabase/functions/_shared/ip-throttle.test.ts
import { assert, assertEquals } from 'jsr:@std/assert@1'
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.108.2'
import { ipThrottleOk } from './ip-throttle.ts'

const reqWithIp = (ip?: string) =>
  new Request('https://fn.example', { headers: ip ? { 'cf-connecting-ip': ip } : {} })

// A stub client capturing the rpc args and returning a canned result.
function stubClient(result: { data?: unknown; error?: { message: string } | null }) {
  const calls: { fn: string; args: unknown }[] = []
  const client = {
    rpc: (fn: string, args: unknown) => {
      calls.push({ fn, args })
      return Promise.resolve({ data: result.data ?? null, error: result.error ?? null })
    },
  } as unknown as SupabaseClient
  return { client, calls }
}

Deno.test('ipThrottleOk — unknown IP is allowed and never hits the DB', async () => {
  const { client, calls } = stubClient({ data: true })
  assertEquals(await ipThrottleOk(reqWithIp(undefined), 'ai-chat', 10, 60, client), true)
  assertEquals(calls.length, 0, 'no RPC for an unknown IP')
})

Deno.test(
  'ipThrottleOk — under limit (RPC true) → allowed, and forwards the bucket/ip/limit',
  async () => {
    const { client, calls } = stubClient({ data: true })
    assertEquals(await ipThrottleOk(reqWithIp('9.9.9.9'), 'ai-chat', 240, 60, client), true)
    assertEquals(calls[0].fn, 'edge_ip_throttle')
    assertEquals(calls[0].args, {
      p_bucket: 'ai-chat',
      p_ip: '9.9.9.9',
      p_limit: 240,
      p_window_seconds: 60,
    })
  },
)

Deno.test('ipThrottleOk — over limit (RPC false) → blocked', async () => {
  const { client } = stubClient({ data: false })
  assertEquals(await ipThrottleOk(reqWithIp('9.9.9.9'), 'ai-chat', 240, 60, client), false)
})

Deno.test('ipThrottleOk — RPC error fails OPEN (allowed)', async () => {
  const { client } = stubClient({ error: { message: 'boom' } })
  assert(await ipThrottleOk(reqWithIp('9.9.9.9'), 'ai-chat', 240, 60, client))
})

// Every other test injects a client, and a refused call lets the request through: with the wrong key
// here nothing would be counted, and nothing would look wrong.
Deno.test('ipThrottleOk — counts with the server key, the only one the RPC accepts', async () => {
  const env = {
    SUPABASE_URL: 'https://project.example',
    SUPABASE_ANON_KEY: 'browser',
    SUPABASE_SERVICE_ROLE_KEY: 'server',
  }
  const envBefore = Object.keys(env).map((name) => [name, Deno.env.get(name)] as const)
  const fetchBefore = globalThis.fetch
  const sent: Request[] = []
  for (const [name, value] of Object.entries(env)) Deno.env.set(name, value)
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    sent.push(new Request(input, init))
    return Promise.resolve(Response.json(false))
  }
  try {
    assertEquals(await ipThrottleOk(reqWithIp('9.9.9.9'), 'ai-chat', 240, 60), false)
  } finally {
    globalThis.fetch = fetchBefore
    for (const [name, value] of envBefore) {
      if (value === undefined) Deno.env.delete(name)
      else Deno.env.set(name, value)
    }
  }
  assertEquals(sent.length, 1)
  assertEquals(sent[0].url, 'https://project.example/rest/v1/rpc/edge_ip_throttle')
  assertEquals(sent[0].headers.get('apikey'), 'server')
  assertEquals(sent[0].headers.get('authorization'), 'Bearer server')
})
