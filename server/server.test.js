import 'dotenv/config'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import jwt from 'jsonwebtoken'
const testPasswords = Array.from({ length: 5 }, () => `test-${randomUUID()}`)

process.env.JWT_SECRET ||= randomUUID()
process.env.PAYMENT_MODE ||= 'test'
process.env.NODE_ENV = 'test'
process.env.SMTP_HOST = ''

const [{ default: app }, { pool }] = await Promise.all([
  import('./server.js'),
  import('./db.js'),
])

const email = `test-${randomUUID()}@example.com`
const githubEmail = `github-${randomUUID()}@example.com`
const linkedGithubEmail = `linked-github-${randomUUID()}@example.com`
const unverifiedGithubEmail = `unverified-github-${randomUUID()}@example.com`
const googleEmail = `google-${randomUUID()}@example.com`
const linkedGoogleEmail = `linked-google-${randomUUID()}@example.com`
const title = `Integration Test Book ${randomUUID()}`
const server = app.listen(0)
const baseUrl = await new Promise((resolve, reject) => {
  server.once('listening', () => resolve(`http://127.0.0.1:${server.address().port}`))
  server.once('error', reject)
})

let bookId
let userId
let githubUserId
let googleUserId
let linkedGithubUserId
let linkedGoogleUserId
let otherLinkUserId
let token
let refreshCookie

before(async () => {
  await pool.query('SELECT 1')
})

after(async () => {
  try {
    if (userId) {
      await pool.query('DELETE FROM orders WHERE user_id = $1', [userId])
      await pool.query('DELETE FROM users WHERE id = $1', [userId])
    }
    if (githubUserId) await pool.query('DELETE FROM users WHERE id = $1', [githubUserId])
    if (googleUserId) await pool.query('DELETE FROM users WHERE id = $1', [googleUserId])
    for (const id of [linkedGithubUserId, linkedGoogleUserId, otherLinkUserId].filter(Boolean)) {
      await pool.query('DELETE FROM users WHERE id = $1', [id])
    }
    if (bookId) await pool.query('DELETE FROM books WHERE id = $1', [bookId])
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await pool.end()
  }
})

const request = async (path, { method = 'GET', body, authorization, cookie } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { response, body: response.status === 204 ? null : await response.json() }
}

test('OAuth providers validate state, link safely, and exchange one-time login codes', async () => {
  const environmentKeys = [
    'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_CALLBACK_URL',
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL', 'FRONTEND_URL',
  ]
  const previousEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]))
  const originalFetch = globalThis.fetch
  const githubId = Number.parseInt(randomUUID().replaceAll('-', '').slice(0, 12), 16)
  let mockedGoogleId = `google-${randomUUID()}`
  let mockedGoogleEmail = googleEmail
  let mockedGoogleEmailVerified = true
  let expectedGoogleChallenge = ''
  let mockedGithubId = githubId
  let mockedEmail = githubEmail
  let mockedEmailVerified = true
  let expectedGithubChallenge = ''
  Object.assign(process.env, {
    GITHUB_CLIENT_ID: 'test-github-client',
    GITHUB_CLIENT_SECRET: randomUUID(),
    GITHUB_CALLBACK_URL: 'http://localhost:4000/api/auth/github/callback',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: randomUUID(),
    GOOGLE_CALLBACK_URL: 'http://localhost:4000/api/auth/google/callback',
    FRONTEND_URL: 'http://localhost:5173',
  })

  globalThis.fetch = async (input, options) => {
    const url = new URL(input)
    if (url.hostname === 'github.com' && url.pathname === '/login/oauth/access_token') {
      const form = new URLSearchParams(options.body)
      assert.equal(
        createHash('sha256').update(form.get('code_verifier')).digest('base64url'),
        expectedGithubChallenge,
      )
      return new Response(JSON.stringify({ access_token: randomUUID() }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.hostname === 'api.github.com' && url.pathname === '/user') {
      return new Response(JSON.stringify({ id: mockedGithubId, login: 'github-reader', name: 'GitHub Reader' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.hostname === 'api.github.com' && url.pathname === '/user/emails') {
      return new Response(JSON.stringify([{ email: mockedEmail, primary: true, verified: mockedEmailVerified }]), {
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
      const form = new URLSearchParams(options.body)
      assert.equal(
        createHash('sha256').update(form.get('code_verifier')).digest('base64url'),
        expectedGoogleChallenge,
      )
      return new Response(JSON.stringify({ access_token: randomUUID() }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.hostname === 'openidconnect.googleapis.com' && url.pathname === '/v1/userinfo') {
      return new Response(JSON.stringify({
        sub: mockedGoogleId,
        email: mockedGoogleEmail,
        email_verified: mockedGoogleEmailVerified,
        name: 'Google Reader',
      }), { headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(input, options)
  }

  try {
    const beginAuthorization = async () => {
      const response = await originalFetch(`${baseUrl}/api/auth/github`, { redirect: 'manual' })
      assert.equal(response.status, 302)
      const url = new URL(response.headers.get('location'))
      assert.equal(url.hostname, 'github.com')
      assert.equal(url.searchParams.get('client_id'), 'test-github-client')
      assert.equal(url.searchParams.get('redirect_uri'), process.env.GITHUB_CALLBACK_URL)
      assert.equal(url.searchParams.get('scope'), 'read:user user:email')
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      expectedGithubChallenge = url.searchParams.get('code_challenge')
      const cookieHeader = response.headers.getSetCookie().find((cookie) => cookie.startsWith('github_oauth_state='))
      assert.ok(cookieHeader.includes('HttpOnly'))
      return { state: url.searchParams.get('state'), cookie: cookieHeader.split(';')[0] }
    }

    const finishCallback = ({ state, cookie }) => originalFetch(
      `${baseUrl}/api/auth/github/callback?code=test-code&state=${state}`,
      { headers: { cookie }, redirect: 'manual' },
    )
    const completeLogin = async (callback) => {
      const cookieHeader = callback.headers.getSetCookie().find((cookie) => cookie.startsWith('github_oauth_token='))
      return originalFetch(`${baseUrl}/api/auth/github/complete`, {
        headers: { cookie: cookieHeader.split(';')[0] },
      })
    }
    const beginGithubLink = async (authorization) => {
      const { response, body } = await request('/api/auth/github/link', {
        method: 'POST',
        authorization,
      })
      assert.equal(response.status, 200)
      const url = new URL(body.authorizationUrl)
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      expectedGithubChallenge = url.searchParams.get('code_challenge')
      const cookieHeader = response.headers.getSetCookie()
        .find((cookie) => cookie.startsWith('github_oauth_state='))
      return { state: url.searchParams.get('state'), cookie: cookieHeader.split(';')[0] }
    }
    const createSessionToken = async (id) => {
      const sessionId = randomUUID()
      await pool.query(
        'INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL \'1 hour\')',
        [sessionId, id],
      )
      return jwt.sign({ sub: String(id), sid: sessionId }, process.env.JWT_SECRET, { expiresIn: '15m' })
    }

    const attempt = await beginAuthorization()

    const invalidState = await originalFetch(
      `${baseUrl}/api/auth/github/callback?code=test-code&state=invalid`,
      { headers: { cookie: attempt.cookie }, redirect: 'manual' },
    )
    assert.equal(new URL(invalidState.headers.get('location')).searchParams.get('oauth_error'), 'invalid_state')
    const differentByteLengthState = `${'é'.repeat(32)}${'x'.repeat(32)}`
    const unicodeInvalidState = await originalFetch(
      `${baseUrl}/api/auth/github/callback?code=test-code&state=${encodeURIComponent(differentByteLengthState)}`,
      { headers: { cookie: attempt.cookie }, redirect: 'manual' },
    )
    assert.equal(unicodeInvalidState.status, 302)
    assert.equal(
      new URL(unicodeInvalidState.headers.get('location')).searchParams.get('oauth_error'),
      'invalid_state',
    )

    const callback = await finishCallback(attempt)
    assert.equal(callback.status, 302)
    assert.equal(new URL(callback.headers.get('location')).searchParams.get('oauth'), 'complete')
    assert.equal(new URL(callback.headers.get('location')).searchParams.get('provider'), 'github')

    const completed = await completeLogin(callback)
    assert.equal(completed.status, 200)
    const result = await completed.json()
    assert.equal(result.user.email, githubEmail)
    assert.equal(result.user.role, 'customer')
    assert.ok(result.token)
    githubUserId = result.user.id

    const replay = await completeLogin(callback)
    assert.equal(replay.status, 401)

    const existing = await pool.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ('Existing Manager', $1, 'preserve-existing-password-hash', 'manager') RETURNING id`,
      [linkedGithubEmail],
    )
    linkedGithubUserId = Number(existing.rows[0].id)
    const managerToken = await createSessionToken(linkedGithubUserId)
    mockedGithubId = githubId + 1
    mockedEmail = linkedGithubEmail

    const automaticLinkAttempt = await finishCallback(await beginAuthorization())
    assert.equal(
      new URL(automaticLinkAttempt.headers.get('location')).searchParams.get('oauth_error'),
      'account_exists',
    )
    assert.equal((await pool.query('SELECT github_id FROM users WHERE id = $1', [linkedGithubUserId])).rows[0].github_id, null)
    assert.equal(
      (await pool.query(
        'SELECT 1 FROM oauth_accounts WHERE provider = $1 AND provider_user_id = $2',
        ['github', String(mockedGithubId)],
      )).rowCount,
      0,
    )

    mockedEmail = `alternate-${linkedGithubEmail}`
    const githubLinkAttempt = await beginGithubLink(managerToken)
    const linkedCallback = await finishCallback(githubLinkAttempt)
    assert.equal(new URL(linkedCallback.headers.get('location')).searchParams.get('oauth'), 'linked')
    const linkedAccount = await pool.query(
      'SELECT github_id, password_hash FROM users WHERE id = $1',
      [linkedGithubUserId],
    )
    assert.equal(linkedAccount.rows[0].github_id, String(mockedGithubId))
    assert.equal(linkedAccount.rows[0].password_hash, 'preserve-existing-password-hash')
    const replayedLinkCallback = await finishCallback(githubLinkAttempt)
    assert.equal(
      new URL(replayedLinkCallback.headers.get('location')).searchParams.get('oauth_error'),
      'invalid_state',
    )

    const otherGithubAccount = await pool.query(
      `INSERT INTO users (name, email, password_hash)
       VALUES ('Other account', $1, 'other-account-password-hash') RETURNING id`,
      [`other-${randomUUID()}@example.com`],
    )
    otherLinkUserId = Number(otherGithubAccount.rows[0].id)
    const conflictCallback = await finishCallback(await beginGithubLink(
      await createSessionToken(otherLinkUserId),
    ))
    assert.equal(conflictCallback.status, 302)
    assert.equal(
      new URL(conflictCallback.headers.get('location')).searchParams.get('oauth_error'),
      'link_conflict',
    )

    const staleLinkToken = await createSessionToken(otherLinkUserId)
    const staleLinkAttempt = await beginGithubLink(staleLinkToken)
    await pool.query(
      'UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1',
      [jwt.decode(staleLinkToken).sid],
    )
    mockedGithubId = githubId + 3
    const expiredLinkCallback = await finishCallback(staleLinkAttempt)
    assert.equal(
      new URL(expiredLinkCallback.headers.get('location')).searchParams.get('oauth_error'),
      'link_session_expired',
    )

    mockedEmail = unverifiedGithubEmail
    mockedEmailVerified = false
    const unverifiedCallback = await finishCallback(await beginAuthorization())
    assert.equal(
      new URL(unverifiedCallback.headers.get('location')).searchParams.get('oauth_error'),
      'email_unavailable',
    )
    assert.equal(
      (await pool.query('SELECT id FROM users WHERE email = $1', [unverifiedGithubEmail])).rowCount,
      0,
    )

    const disabledGoogle = await originalFetch(`${baseUrl}/api/auth/google`, { redirect: 'manual' })
    assert.equal(new URL(disabledGoogle.headers.get('location')).searchParams.get('oauth_error'), 'not_configured')
    assert.equal(new URL(disabledGoogle.headers.get('location')).searchParams.get('provider'), 'google')

    Object.assign(process.env, {
      GOOGLE_CLIENT_ID: 'test-google-client',
      GOOGLE_CLIENT_SECRET: randomUUID(),
    })
    const beginGoogleAuthorization = async () => {
      const response = await originalFetch(`${baseUrl}/api/auth/google`, { redirect: 'manual' })
      assert.equal(response.status, 302)
      const url = new URL(response.headers.get('location'))
      assert.equal(url.hostname, 'accounts.google.com')
      assert.equal(url.searchParams.get('client_id'), 'test-google-client')
      assert.equal(url.searchParams.get('redirect_uri'), process.env.GOOGLE_CALLBACK_URL)
      assert.equal(url.searchParams.get('scope'), 'openid email profile')
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      expectedGoogleChallenge = url.searchParams.get('code_challenge')
      const cookieHeader = response.headers.getSetCookie()
        .find((cookie) => cookie.startsWith('google_oauth_state='))
      assert.ok(cookieHeader.includes('HttpOnly'))
      return { state: url.searchParams.get('state'), cookie: cookieHeader.split(';')[0] }
    }
    const finishGoogleAuthorization = ({ state, cookie }) => originalFetch(
      `${baseUrl}/api/auth/google/callback?code=test-code&state=${state}`,
      { headers: { cookie }, redirect: 'manual' },
    )
    const completeGoogleLogin = (callback) => {
      const cookieHeader = callback.headers.getSetCookie()
        .find((cookie) => cookie.startsWith('google_oauth_token='))
      return originalFetch(`${baseUrl}/api/auth/google/complete`, {
        headers: { cookie: cookieHeader.split(';')[0] },
      })
    }
    const beginGoogleLink = async (authorization) => {
      const { response, body } = await request('/api/auth/google/link', {
        method: 'POST',
        authorization,
      })
      assert.equal(response.status, 200)
      const url = new URL(body.authorizationUrl)
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      expectedGoogleChallenge = url.searchParams.get('code_challenge')
      const cookieHeader = response.headers.getSetCookie()
        .find((cookie) => cookie.startsWith('google_oauth_state='))
      return { state: url.searchParams.get('state'), cookie: cookieHeader.split(';')[0] }
    }

    const googleAttempt = await beginGoogleAuthorization()
    const invalidGoogleState = await originalFetch(
      `${baseUrl}/api/auth/google/callback?code=test-code&state=invalid`,
      { headers: { cookie: googleAttempt.cookie }, redirect: 'manual' },
    )
    assert.equal(
      new URL(invalidGoogleState.headers.get('location')).searchParams.get('oauth_error'),
      'invalid_state',
    )
    const googleCallback = await finishGoogleAuthorization(googleAttempt)
    assert.equal(googleCallback.status, 302)
    assert.equal(new URL(googleCallback.headers.get('location')).searchParams.get('oauth'), 'complete')
    const googleCompleted = await completeGoogleLogin(googleCallback)
    assert.equal(googleCompleted.status, 200)
    const googleResult = await googleCompleted.json()
    assert.equal(googleResult.user.email, googleEmail)
    assert.equal(googleResult.user.role, 'customer')
    googleUserId = googleResult.user.id
    assert.equal((await completeGoogleLogin(googleCallback)).status, 401)

    const existingGoogleAccount = await pool.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ('Existing Google Manager', $1, 'preserve-google-password-hash', 'manager') RETURNING id`,
      [linkedGoogleEmail],
    )
    linkedGoogleUserId = Number(existingGoogleAccount.rows[0].id)
    const googleManagerToken = await createSessionToken(linkedGoogleUserId)
    mockedGoogleId = `google-${randomUUID()}`
    mockedGoogleEmail = linkedGoogleEmail
    const automaticGoogleLink = await finishGoogleAuthorization(await beginGoogleAuthorization())
    assert.equal(
      new URL(automaticGoogleLink.headers.get('location')).searchParams.get('oauth_error'),
      'account_exists',
    )
    assert.equal(
      (await pool.query(
        'SELECT 1 FROM oauth_accounts WHERE provider = $1 AND provider_user_id = $2',
        ['google', mockedGoogleId],
      )).rowCount,
      0,
    )

    mockedGoogleEmail = `alternate-${linkedGoogleEmail}`
    const googleLinkCallback = await finishGoogleAuthorization(await beginGoogleLink(googleManagerToken))
    assert.equal(new URL(googleLinkCallback.headers.get('location')).searchParams.get('oauth'), 'linked')
    assert.equal(
      (await pool.query('SELECT role, password_hash FROM users WHERE id = $1', [linkedGoogleUserId])).rows[0].role,
      'manager',
    )
    assert.equal(
      (await pool.query('SELECT password_hash FROM users WHERE id = $1', [linkedGoogleUserId])).rows[0].password_hash,
      'preserve-google-password-hash',
    )

    const googleConflictCallback = await finishGoogleAuthorization(await beginGoogleLink(
      await createSessionToken(otherLinkUserId),
    ))
    assert.equal(googleConflictCallback.status, 302)
    assert.equal(
      new URL(googleConflictCallback.headers.get('location')).searchParams.get('oauth_error'),
      'link_conflict',
    )

    mockedGoogleEmailVerified = false
    mockedGoogleEmail = `unverified-${googleEmail}`
    const unverifiedGoogleCallback = await finishGoogleAuthorization(await beginGoogleAuthorization())
    assert.equal(
      new URL(unverifiedGoogleCallback.headers.get('location')).searchParams.get('oauth_error'),
      'email_unavailable',
    )
    assert.equal(
      (await pool.query('SELECT id FROM users WHERE email = $1', [mockedGoogleEmail])).rowCount,
      0,
    )
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('customer registration, authorization, and test-order inventory lifecycle', async (t) => {
  await t.test('rejects invalid registration data', async () => {
    const { response } = await request('/api/auth/register', {
      method: 'POST',
      body: { name: 'A', email: 'invalid', password: testPasswords[0] },
    })
    assert.equal(response.status, 400)
  })

  await t.test('registers customers and enforces customer-only access', async () => {
    const { response, body } = await request('/api/auth/register', {
      method: 'POST',
      body: { name: ' Test Customer ', email, password: testPasswords[1] },
    })
    assert.equal(response.status, 201)
    assert.equal(body.user.role, 'customer')
    assert.equal(body.user.name, 'Test Customer')
    assert.equal(Object.hasOwn(body.user, 'password_hash'), false)
    token = body.token
    userId = body.user.id
    const tokenClaims = jwt.decode(token)
    assert.ok(tokenClaims.exp > tokenClaims.iat)
    assert.ok(tokenClaims.exp - tokenClaims.iat <= 60 * 60)
    const cookieHeader = response.headers.getSetCookie()
      .find((cookie) => cookie.startsWith('bookstore_refresh='))
    assert.ok(cookieHeader.includes('HttpOnly'))
    assert.ok(cookieHeader.includes('SameSite=Lax'))
    refreshCookie = cookieHeader.split(';')[0]

    const adminResponse = await request('/api/admin/stats', { authorization: token })
    assert.equal(adminResponse.response.status, 403)

    const decodedToken = jwt.decode(token)
    const forgedRoleToken = jwt.sign(
      { sub: String(userId), sid: decodedToken.sid, role: 'admin' },
      process.env.JWT_SECRET,
      { expiresIn: '5m' },
    )
    assert.equal((await request('/api/admin/stats', { authorization: forgedRoleToken })).response.status, 403)

    const legacyToken = jwt.sign(
      { sub: String(userId) },
      process.env.JWT_SECRET,
      { expiresIn: '1h' },
    )
    assert.equal((await request('/api/profile', { authorization: legacyToken })).response.status, 401)

    const unauthenticatedResponse = await request('/api/orders')
    assert.equal(unauthenticatedResponse.response.status, 401)
    const unauthenticatedLink = await request('/api/auth/github/link', { method: 'POST' })
    assert.equal(unauthenticatedLink.response.status, 401)
  })

  await t.test('uses server-side prices, prevents overselling, and restores stock on cancellation', async () => {
    const inserted = await pool.query(
      `INSERT INTO books (title, author, category, price, stock, release, cover_gradient, short_title)
       VALUES ($1, 'Test Author', 'Testing', 12.50, 3, 2026, 'none', 'IT')
       RETURNING id`,
      [title],
    )
    bookId = Number(inserted.rows[0].id)

    const insufficient = await request('/api/orders', {
      method: 'POST',
      authorization: token,
      body: { items: [{ id: bookId, quantity: 4 }] },
    })
    assert.equal(insufficient.response.status, 409)
    assert.match(insufficient.body.message, /enough stock/)
    assert.equal(Number((await pool.query('SELECT stock FROM books WHERE id = $1', [bookId])).rows[0].stock), 3)

    const placed = await request('/api/orders', {
      method: 'POST',
      authorization: token,
      body: { items: [{ id: bookId, quantity: 1 }, { id: bookId, quantity: 1, price: 0.01 }] },
    })
    assert.equal(placed.response.status, 201)
    assert.equal(placed.body.order.subtotal, 25)
    assert.equal(placed.body.order.total, 33)
    assert.equal(placed.body.order.paymentMode, 'test')
    assert.equal(Number((await pool.query('SELECT stock FROM books WHERE id = $1', [bookId])).rows[0].stock), 1)

    const cancelled = await request(`/api/orders/${placed.body.order.id}/cancel`, {
      method: 'PATCH',
      authorization: token,
    })
    assert.equal(cancelled.response.status, 200)
    assert.equal(cancelled.body.status, 'cancelled')
    assert.equal(Number((await pool.query('SELECT stock FROM books WHERE id = $1', [bookId])).rows[0].stock), 3)

    const repeatedCancellation = await request(`/api/orders/${placed.body.order.id}/cancel`, {
      method: 'PATCH',
      authorization: token,
    })
    assert.equal(repeatedCancellation.response.status, 409)
    assert.equal(Number((await pool.query('SELECT stock FROM books WHERE id = $1', [bookId])).rows[0].stock), 3)
  })
})

test('refresh-token reuse revokes the session and password reset is single-use', async () => {
  const noSession = await request('/api/auth/refresh', { method: 'POST' })
  assert.equal(noSession.response.status, 204)

  const firstRotation = await request('/api/auth/refresh', {
    method: 'POST',
    cookie: refreshCookie,
  })
  assert.equal(firstRotation.response.status, 200)
  const rotatedCookieHeader = firstRotation.response.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('bookstore_refresh='))
  const rotatedCookie = rotatedCookieHeader.split(';')[0]
  assert.notEqual(rotatedCookie, refreshCookie)

  const replay = await request('/api/auth/refresh', {
    method: 'POST',
    cookie: refreshCookie,
  })
  assert.equal(replay.response.status, 401)
  const revokedRefresh = await request('/api/auth/refresh', {
    method: 'POST',
    cookie: rotatedCookie,
  })
  assert.equal(revokedRefresh.response.status, 401)
  const revokedAccess = await request('/api/auth/me', {
    authorization: firstRotation.body.token,
  })
  assert.equal(revokedAccess.response.status, 401)

  const forgotResponse = await request('/api/auth/forgot-password', {
    method: 'POST',
    body: { email },
  })
  assert.equal(forgotResponse.response.status, 503)

  const makeResetToken = async () => {
    const resetToken = randomUUID()
    const tokenHash = createHash('sha256').update(resetToken).digest('hex')
    await pool.query(
      'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL \'15 minutes\')',
      [userId, tokenHash],
    )
    return resetToken
  }
  const firstResetToken = await makeResetToken()
  const firstReset = await request('/api/auth/reset-password', {
    method: 'POST',
    body: { token: firstResetToken, password: testPasswords[2] },
  })
  assert.equal(firstReset.response.status, 200)
  const resetReplay = await request('/api/auth/reset-password', {
    method: 'POST',
    body: { token: firstResetToken, password: testPasswords[3] },
  })
  assert.equal(resetReplay.response.status, 400)

  const login = await request('/api/auth/login', {
    method: 'POST',
    body: { email, password: testPasswords[2] },
  })
  assert.equal(login.response.status, 200)
  const loginCookie = login.response.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('bookstore_refresh='))
    .split(';')[0]
  assert.equal((await request('/api/auth/me', { authorization: login.body.token })).response.status, 200)

  const secondResetToken = await makeResetToken()
  const secondReset = await request('/api/auth/reset-password', {
    method: 'POST',
    body: { token: secondResetToken, password: testPasswords[4] },
  })
  assert.equal(secondReset.response.status, 200)
  assert.equal((await request('/api/auth/me', { authorization: login.body.token })).response.status, 401)
  assert.equal((await request('/api/auth/refresh', {
    method: 'POST',
    cookie: loginCookie,
  })).response.status, 401)

  const concurrentLogin = await request('/api/auth/login', {
    method: 'POST',
    body: { email, password: testPasswords[4] },
  })
  const concurrentCookie = concurrentLogin.response.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('bookstore_refresh='))
    .split(';')[0]
  const concurrentRotations = await Promise.all([
    request('/api/auth/refresh', { method: 'POST', cookie: concurrentCookie }),
    request('/api/auth/refresh', { method: 'POST', cookie: concurrentCookie }),
  ])
  assert.deepEqual(
    concurrentRotations.map(({ response }) => response.status).sort(),
    [200, 401],
  )
  const rotatedSessionCookie = concurrentRotations
    .find(({ response }) => response.status === 200)
    .response.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('bookstore_refresh='))
    .split(';')[0]
  assert.equal((await request('/api/auth/refresh', {
    method: 'POST',
    cookie: rotatedSessionCookie,
  })).response.status, 401)

  const logoutLogin = await request('/api/auth/login', {
    method: 'POST',
    body: { email, password: testPasswords[4] },
  })
  const logoutCookie = logoutLogin.response.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('bookstore_refresh='))
    .split(';')[0]
  assert.equal((await request('/api/auth/logout', {
    method: 'POST',
    cookie: logoutCookie,
  })).response.status, 200)
  assert.equal((await request('/api/auth/me', { authorization: logoutLogin.body.token })).response.status, 401)
  assert.equal((await request('/api/auth/refresh', {
    method: 'POST',
    cookie: logoutCookie,
  })).response.status, 401)
})
