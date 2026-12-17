import test from 'node:test'
import assert from 'node:assert/strict'
import { createGoogleWalletDemo } from './google-wallet.mjs'

const issuerId = '9007199254740993' // Synthetic int64 outside Number's safe range
const account = { issuerId, contactInfo: { name: 'Do not return me' } }
const passClass = {
  id: `${issuerId}.campus_demo_class_v1`,
  textModulesData: [{ id: 'demo_v1', body: 'For testing only. No building access.' }],
}
const active = {
  id: `${issuerId}.campus_demo_object_v1`,
  classId: passClass.id,
  cardTitle: { defaultValue: { language: 'en-US', value: 'Campus demo' } },
  header: { defaultValue: { language: 'en-US', value: 'Test only · No entry' } },
  state: 'ACTIVE',
}
const inactive = { ...active, state: 'INACTIVE' }
const api = 'https://walletobjects.googleapis.com/walletobjects/v1'
const issuerPath = `issuer/${issuerId}`
const classPath = `genericClass/${passClass.id}`
const objectPath = `genericObject/${active.id}`

// A queue of synthetic HTTP responses. No network fallback, including on failure.
function simulate(responses, overrides = {}) {
  const calls = []
  const scopes = []
  const wallet = createGoogleWalletDemo({
    issuerId,
    confirmedDemoIssuerId: issuerId,
    async getAccessToken(scope) {
      scopes.push(scope)
      return 'offline-only'
    },
    async transport(url, init) {
      calls.push({ url, ...init })
      const reply = responses.shift()
      if (reply instanceof Response) return reply
      if (typeof reply === 'number') return new Response('sensitive details', { status: reply })
      return Response.json(reply)
    },
    ...overrides,
  })
  const requests = () => calls.map(({ url, method }) => `${method} ${url.slice(api.length + 1)}`)
  return { wallet, calls, requests, scopes }
}

test('issuer lookup returns only the matching ID and no implied approval', async () => {
  const { wallet, calls, scopes } = simulate([account], { confirmedDemoIssuerId: undefined })
  assert.deepEqual(await wallet.checkIssuer(), { issuerId, publishingAccess: 'unknown' })
  assert.deepEqual(scopes, ['https://www.googleapis.com/auth/wallet_object.issuer'])
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.method, 'GET')
  assert.equal(call.url, `${api}/${issuerPath}`)
  assert.equal(call.body, undefined)
  assert.deepEqual(call.headers, { Authorization: 'Bearer offline-only' })
  assert.equal(call.redirect, 'error')
  assert.ok(call.signal instanceof AbortSignal)
})

test('invalid IDs, implicit transports and missing or mismatched confirmation fail closed', async () => {
  for (const id of [123, '0', '01', '1/2', '-1', '9223372036854775808']) {
    assert.throws(() => simulate([], { issuerId: id }), /issuer ID/)
  }
  assert.throws(() => simulate([], { transport: undefined }), /transport/)
  assert.throws(() => simulate([], { getAccessToken: undefined }), /supplier/)
  for (const confirmedDemoIssuerId of [undefined, '123']) {
    const { wallet, calls, scopes } = simulate([], { confirmedDemoIssuerId })
    await assert.rejects(wallet.ensureDemoPass(), /confirmation/)
    await assert.rejects(wallet.deactivateDemoPass(), /confirmation/)
    assert.deepEqual([calls, scopes], [[], []])
  }
})

test('creates the class before the object and repeated setup only reads', async () => {
  const { wallet, calls, requests } = simulate([account, 404, passClass, 404, active, account, passClass, active])
  const result = { classId: passClass.id, objectId: active.id, state: 'ACTIVE' }
  assert.deepEqual(await wallet.ensureDemoPass(), result)
  assert.deepEqual(await wallet.ensureDemoPass(), result)
  assert.deepEqual(requests(), [
    `GET ${issuerPath}`, `GET ${classPath}`, 'POST genericClass', `GET ${objectPath}`, 'POST genericObject',
    `GET ${issuerPath}`, `GET ${classPath}`, `GET ${objectPath}`,
  ])
  assert.equal(calls[2].headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[2].body), passClass)
  assert.deepEqual(JSON.parse(calls[4].body), active)
})

test('racing inserts re-read the resource and preserve an inactive pass', async () => {
  const { wallet, requests } = simulate([account, 404, 409, passClass, 404, 409, inactive])
  assert.equal((await wallet.ensureDemoPass()).state, 'INACTIVE')
  assert.deepEqual(requests(), [
    `GET ${issuerPath}`, `GET ${classPath}`, 'POST genericClass', `GET ${classPath}`,
    `GET ${objectPath}`, 'POST genericObject', `GET ${objectPath}`,
  ])
})

test('deactivation sends only the display state and never recreates or reactivates', async () => {
  const { wallet, calls, requests } = simulate([
    account, passClass, active, inactive, account, passClass, inactive, account, passClass, 404,
  ])
  assert.equal((await wallet.deactivateDemoPass()).state, 'INACTIVE')
  assert.equal((await wallet.deactivateDemoPass()).state, 'INACTIVE')
  await assert.rejects(wallet.deactivateDemoPass(), { status: 404 })
  assert.deepEqual(requests().filter(r => !r.startsWith('GET')), [`PATCH ${objectPath}`])
  assert.deepEqual(JSON.parse(calls[3].body), { state: 'INACTIVE' })
  const ignoredPatch = simulate([account, passClass, active, active])
  await assert.rejects(ignoredPatch.wallet.deactivateDemoPass(), /did not confirm/)
})

test('refuses a different issuer, unmarked class, enabled redemption or unexpected object', async () => {
  for (const responses of [
    [{ issuerId: '123' }],
    [account, { id: passClass.id }],
    [account, { ...passClass, enableSmartTap: true }],
    [account, passClass, { ...active, classId: '123.other' }],
    [account, passClass, { ...active, id: '123.other' }],
    [account, passClass, { ...active, barcode: {} }],
    [account, passClass, { ...active, state: 'UNKNOWN' }],
  ]) {
    const { wallet, calls } = simulate(responses)
    await assert.rejects(wallet.deactivateDemoPass(), /mismatch|Unexpected/)
    assert.ok(calls.every(c => c.method === 'GET'))
  }
})

test('non-missing failures stop the sequence and exclude sensitive data', async () => {
  for (const status of [401, 403, 429, 500]) {
    const { wallet, calls } = simulate([account, status])
    await assert.rejects(wallet.ensureDemoPass(), { status, message: `Wallet HTTP ${status}` })
    assert.equal(calls.length, 2)
  }
  const issuerMissing = simulate([404])
  await assert.rejects(issuerMissing.wallet.ensureDemoPass(), { status: 404 })
  assert.deepEqual(issuerMissing.requests(), [`GET ${issuerPath}`])
  const fail = () => { throw new Error('sensitive details') }
  await assert.rejects(simulate([], { getAccessToken: fail }).wallet.checkIssuer(), { message: 'Wallet token supplier failed' })
  await assert.rejects(simulate([], { transport: fail }).wallet.checkIssuer(), { message: 'Wallet transport failed' })
  await assert.rejects(simulate([new Response('sensitive details')]).wallet.checkIssuer(), { message: 'Invalid Wallet response' })
  const invalid = simulate([], { getAccessToken: () => 'invalid\nheader' })
  await assert.rejects(invalid.wallet.checkIssuer(), /Invalid Wallet access token/)
  assert.deepEqual(invalid.calls, [])
})
