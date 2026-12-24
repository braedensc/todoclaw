import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { AuthClient } from '@supabase/supabase-js'

// Mock the Supabase client (src/lib/supabase throws at import without env vars).
// vi.hoisted so the mock fns exist before the hoisted vi.mock factory runs.
const { signInWithPassword, signUp, resetPasswordForEmail } = vi.hoisted(() => ({
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(),
}))
vi.mock('../../lib/supabase', () => ({
  supabase: { auth: { signInWithPassword, signUp, resetPasswordForEmail } },
}))

import { AuthForm } from './AuthForm'

// The real auth client with only the network faked, so a failure reaches the form in the shape the
// library really hands it back: an ordinary { error } answer, not a throw.
function authClientWith(fetch: () => Promise<Response>) {
  return new AuthClient({
    url: 'http://auth.test',
    fetch,
    persistSession: false,
    autoRefreshToken: false,
  })
}
const offline = () => Promise.reject(new TypeError('Failed to fetch'))
const answer = (status: number, body: string) => () =>
  Promise.resolve(new Response(body, { status }))
const json = (status: number, msg: string) => answer(status, JSON.stringify({ msg }))

// Outages that any address runs into alike.
const OUTAGES = [
  { name: '402', fetch: json(402, 'exceed_egress_quota') },
  { name: '402 with a non-JSON body', fetch: answer(402, '<html>Payment Required</html>') },
  { name: '502', fetch: json(502, 'Bad Gateway') },
  { name: '503 with a non-JSON body', fetch: answer(503, '<html>Service Unavailable</html>') },
  { name: '505', fetch: json(505, 'HTTP Version Not Supported') },
  { name: '540', fetch: json(540, 'Project paused') },
]
// The two statuses the auth server itself answers with when sending the mail fails or hangs.
const MAIL_STEP_ERRORS = [
  { name: '500', fetch: json(500, 'Error sending recovery email') },
  { name: '500 with an empty JSON body', fetch: answer(500, '{}') },
  { name: '500 with a non-JSON body', fetch: answer(500, '<html>Internal Server Error</html>') },
  { name: '504', fetch: json(504, 'Processing this request timed out') },
]
const SERVER_ERRORS = [...OUTAGES, ...MAIL_STEP_ERRORS]

const refusal = (status: number, error_code: string, msg: string) =>
  answer(status, JSON.stringify({ error_code, msg }))

const RESET_SENT =
  'If that address has an account, a reset link should arrive soon. No email? Ask the owner.'

describe('AuthForm (invite-only, sign-in only)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    signInWithPassword.mockResolvedValue({ error: null })
    resetPasswordForEmail.mockResolvedValue({ error: null })
  })

  it('offers sign-in only — no account-creation affordance', () => {
    render(<AuthForm />)
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    // No sign-up toggle or button of any kind.
    expect(screen.queryByText(/sign up/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/create account/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/need an account/i)).not.toBeInTheDocument()
    expect(screen.getByText(/invite-only/i)).toBeInTheDocument()
  })

  it('calls signInWithPassword on submit and never signUp', async () => {
    render(<AuthForm />)
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), {
      target: { value: 'braeden@example.com' },
    })
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'hunter2!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() =>
      expect(signInWithPassword).toHaveBeenCalledWith({
        email: 'braeden@example.com',
        password: 'hunter2!',
      }),
    )
    expect(signUp).not.toHaveBeenCalled()
  })

  it('clears the spinner when sign-in throws rather than returning an error', async () => {
    signInWithPassword.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<AuthForm />)
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), {
      target: { value: 'x@y.com' },
    })
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'hunter2!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(
      await screen.findByText('We couldn’t reach the server. Check your connection and try again.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  })

  function submitSignIn() {
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), {
      target: { value: 'x@y.com' },
    })
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'hunter2!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  }

  it('says the server can’t be reached when there is no connection', async () => {
    const client = authClientWith(offline)
    signInWithPassword.mockImplementation((c) => client.signInWithPassword(c))
    render(<AuthForm />)
    submitSignIn()

    expect(
      await screen.findByText('We couldn’t reach the server. Check your connection and try again.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  })

  it.each(SERVER_ERRORS)('says the app isn’t available on a $name', async ({ fetch }) => {
    const client = authClientWith(fetch)
    signInWithPassword.mockImplementation((c) => client.signInWithPassword(c))
    render(<AuthForm />)
    submitSignIn()

    const shown = await screen.findByText(/The app isn’t available right now/)
    expect(shown.textContent).toBe('The app isn’t available right now. Please try again later.')
  })

  it('still says the email or password is wrong', async () => {
    const client = authClientWith(
      answer(
        400,
        JSON.stringify({ error_code: 'invalid_credentials', msg: 'Invalid login credentials' }),
      ),
    )
    signInWithPassword.mockImplementation((c) => client.signInWithPassword(c))
    render(<AuthForm />)
    submitSignIn()

    expect(await screen.findByText('Invalid login credentials')).toBeInTheDocument()
  })

  it('surfaces a sign-in error', async () => {
    signInWithPassword.mockResolvedValue({ error: { message: 'Invalid login credentials' } })
    render(<AuthForm />)
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), {
      target: { value: 'x@y.com' },
    })
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'wrongpw' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByText('Invalid login credentials')).toBeInTheDocument()
  })
  describe('forgot password', () => {
    function requestReset(address: string) {
      fireEvent.change(screen.getByPlaceholderText('you@example.com'), {
        target: { value: address },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }))
    }

    it('mails a reset link for the address in the email field', async () => {
      render(<AuthForm />)
      requestReset('braeden@example.com')

      await waitFor(() =>
        expect(resetPasswordForEmail).toHaveBeenCalledWith('braeden@example.com', {
          redirectTo: window.location.origin,
        }),
      )
      expect(signInWithPassword).not.toHaveBeenCalled()
    })

    // The whole point of the neutral copy: a reset form that distinguishes the two is an
    // account-existence oracle. GoTrue answers 200 either way, so our side must not branch.
    it('says exactly the same thing for a registered and an unregistered address', async () => {
      const { unmount } = render(<AuthForm />)
      requestReset('known@example.com')
      const known = (await screen.findByText(/reset link should arrive/)).textContent
      unmount()

      render(<AuthForm />)
      requestReset('nobody@example.com')
      const unknown = (await screen.findByText(/reset link should arrive/)).textContent

      expect(unknown).toBe(known)
    })

    it('asks for an email address instead of sending an empty request', async () => {
      render(<AuthForm />)
      fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }))

      expect(await screen.findByText(/Enter your email address first/)).toBeInTheDocument()
      expect(resetPasswordForEmail).not.toHaveBeenCalled()
    })

    // The original report: clicking Forgot password put "…" on the SIGN IN button and left it
    // there forever, because a call that throws skipped the setBusy(false) that followed it. The
    // library hands most failures back as { error }, a lost connection included, but can still throw.
    it('clears the spinner and explains itself when the request throws', async () => {
      resetPasswordForEmail.mockRejectedValue(new TypeError('Failed to fetch'))
      render(<AuthForm />)
      requestReset('braeden@example.com')

      expect(await screen.findByText(/couldn’t reach the server/)).toBeInTheDocument()
      // Back to an actionable control, not a stuck spinner.
      expect(await screen.findByRole('button', { name: 'Forgot password?' })).toBeEnabled()
    })

    it('shows progress on the control that was clicked, not on Sign in', async () => {
      let settle: (v: { error: null }) => void = () => {}
      resetPasswordForEmail.mockReturnValue(
        new Promise((r) => {
          settle = r
        }),
      )
      render(<AuthForm />)
      requestReset('braeden@example.com')

      expect(await screen.findByRole('button', { name: 'Sending reset link…' })).toBeInTheDocument()
      // The sign-in button must not be the thing that appears to be working.
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()

      settle({ error: null })
      expect(await screen.findByText(/reset link should arrive/)).toBeInTheDocument()
    })

    // GoTrue sends the mail before it answers, so a slow sender makes this request slow. Say
    // something true instead of spinning — and do not tell them to retry straight into the limit.
    it('stops waiting after the timeout and says the link may still arrive', async () => {
      vi.useFakeTimers()
      try {
        resetPasswordForEmail.mockReturnValue(new Promise(() => {}))
        render(<AuthForm />)
        requestReset('braeden@example.com')

        await vi.advanceTimersByTimeAsync(15_000)

        expect(screen.getByText(/taking longer than usual/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Forgot password?' })).toBeEnabled()
      } finally {
        vi.useRealTimers()
      }
    })

    // The per-IP request limit and the address format check both come before the account lookup.
    it.each([
      { status: 429, code: 'over_request_rate_limit', msg: 'Request rate limit reached' },
      { status: 400, code: 'validation_failed', msg: 'Unable to validate email address' },
    ])('shows a refusal any address can get: $code', async ({ status, code, msg }) => {
      const client = authClientWith(refusal(status, code, msg))
      resetPasswordForEmail.mockImplementation((e, o) => client.resetPasswordForEmail(e, o))
      render(<AuthForm />)
      requestReset('braeden@example.com')

      expect(await screen.findByText(msg)).toBeInTheDocument()
      expect(screen.queryByText(/reset link should arrive/)).not.toBeInTheDocument()
    })

    it('says the server can’t be reached when there is no connection', async () => {
      const client = authClientWith(offline)
      resetPasswordForEmail.mockImplementation((e, o) => client.resetPasswordForEmail(e, o))
      render(<AuthForm />)
      requestReset('braeden@example.com')

      expect(await screen.findByText(/couldn’t reach the server to send/)).toBeInTheDocument()
      expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument()
    })

    it.each(OUTAGES)('says plainly that the send failed on a $name', async ({ fetch }) => {
      const client = authClientWith(fetch)
      resetPasswordForEmail.mockImplementation((e, o) => client.resetPasswordForEmail(e, o))
      render(<AuthForm />)
      requestReset('braeden@example.com')

      const shown = await screen.findByText(/The app isn’t available right now/)
      expect(shown.textContent).toBe(
        'We couldn’t send a reset link. The app isn’t available right now — please try again later.',
      )
      expect(screen.queryByText(/reset link should arrive/)).not.toBeInTheDocument()
    })

    // An unknown address gets a 200, so anything that only a real account can run into has to
    // read the same as a 200, or the form tells which addresses have accounts.
    it.each([
      ...MAIL_STEP_ERRORS,
      {
        name: 'the resend limit',
        fetch: refusal(
          429,
          'over_email_send_rate_limit',
          'For security purposes, you can only request this after 51 seconds.',
        ),
      },
      {
        name: 'an address the mail server may not send to',
        fetch: refusal(400, 'email_address_not_authorized', 'Email address not authorized'),
      },
      { name: 'a refusal with an empty JSON body', fetch: answer(400, '{}') },
      { name: 'a refusal with an empty message', fetch: json(400, '') },
    ])('answers as it does for an unknown address on $name', async ({ fetch }) => {
      const client = authClientWith(fetch)
      resetPasswordForEmail.mockImplementation((e, o) => client.resetPasswordForEmail(e, o))
      render(<AuthForm />)
      requestReset('braeden@example.com')

      expect(await screen.findByText(RESET_SENT)).toBeInTheDocument()
      expect(screen.queryByText(/couldn’t|isn’t|seconds|authorized|\{\}/)).not.toBeInTheDocument()
    })
  })
})
