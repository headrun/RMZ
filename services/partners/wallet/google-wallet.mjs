const api = 'https://walletobjects.googleapis.com/walletobjects/v1'
const scope = 'https://www.googleapis.com/auth/wallet_object.issuer'

// One fixed, synthetic example per isolated demo issuer. No employee input.
function example(issuerId) {
  const classId = `${issuerId}.campus_demo_class_v1`
  const english = value => ({ defaultValue: { language: 'en-US', value } })
  return {
    passClass: {
      id: classId,
      textModulesData: [{ id: 'demo_v1', body: 'For testing only. No building access.' }],
    },
    passObject: {
      id: `${issuerId}.campus_demo_object_v1`,
      classId,
      cardTitle: english('Campus demo'),
      header: english('Test only · No entry'),
      state: 'ACTIVE',
    },
  }
}

// The caller supplies both dependencies. Importing this module never selects
// a network transport, reads environment variables or loads credentials.
export function createGoogleWalletDemo({ issuerId, getAccessToken, transport, confirmedDemoIssuerId }) {
  if (typeof issuerId !== 'string' || !/^[1-9]\d{0,18}$/.test(issuerId) ||
      BigInt(issuerId) > 9223372036854775807n) {
    throw new TypeError('Expected a positive int64 issuer ID as a decimal string')
  }
  if (typeof getAccessToken !== 'function' || typeof transport !== 'function') {
    throw new TypeError('Provide a token supplier and a fetch-compatible transport')
  }
  const { passClass, passObject } = example(issuerId)

  async function request(path, method = 'GET', body) {
    let token
    try {
      token = await getAccessToken(scope)
    } catch {
      throw new Error('Wallet token supplier failed')
    }
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
      throw new Error('Invalid Wallet access token')
    }
    const headers = { Authorization: `Bearer ${token}` }
    if (body) headers['Content-Type'] = 'application/json'
    let response
    try {
      response = await transport(`${api}/${path}`, {
        method, headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000), redirect: 'error',
      })
    } catch {
      // Transport errors may contain an authorization header or account data.
      throw new Error('Wallet transport failed')
    }
    if (!(response instanceof Response)) throw new Error('Invalid Wallet response')
    if (!response.ok) {
      const status = response.status
      await response.body?.cancel().catch(() => {})
      throw Object.assign(new Error(`Wallet HTTP ${status}`), { status })
    }
    try {
      const result = await response.json()
      if (result && typeof result === 'object' && !Array.isArray(result)) return result
    } catch {
      // Exclude the raw response body from the caller-visible error.
    }
    throw new Error('Invalid Wallet response')
  }

  async function checkIssuer() {
    const account = await request(`issuer/${issuerId}`)
    if (account.issuerId !== issuerId) throw new Error('Wallet issuer mismatch')
    // The Issuer API does not report demo mode or publishing approval.
    return { issuerId, publishingAccess: 'unknown' }
  }

  async function load(collection, sample, createMissing) {
    const path = `${collection}/${sample.id}`
    try {
      return await request(path)
    } catch (error) {
      if (!createMissing || error.status !== 404) throw error
    }
    try {
      return await request(collection, 'POST', sample)
    } catch (error) {
      // A concurrent creator may have won. Read once and check ownership.
      if (error.status !== 409) throw error
      return request(path)
    }
  }

  function checkObject(object) {
    if (object.id !== passObject.id || object.classId !== passClass.id ||
        object.cardTitle?.defaultValue?.value !== passObject.cardTitle.defaultValue.value ||
        object.header?.defaultValue?.value !== passObject.header.defaultValue.value ||
        object.barcode || object.rotatingBarcode || object.smartTapRedemptionValue ||
        !['ACTIVE', 'INACTIVE'].includes(object.state)) {
      throw new Error('Unexpected Wallet demo object')
    }
  }

  async function loadDemo(createMissing) {
    if (confirmedDemoIssuerId !== issuerId) throw new Error('Demo issuer confirmation required')
    await checkIssuer()
    const existing = await load('genericClass', passClass, createMissing)
    const marker = passClass.textModulesData[0]
    if (existing.id !== passClass.id || existing.enableSmartTap || existing.redemptionIssuers?.length ||
        !Array.isArray(existing.textModulesData) || existing.textModulesData.length !== 1 ||
        existing.textModulesData[0]?.id !== marker.id || existing.textModulesData[0]?.body !== marker.body) {
      throw new Error('Unexpected Wallet demo class')
    }
    const object = await load('genericObject', passObject, createMissing)
    checkObject(object)
    return { classId: passClass.id, objectId: passObject.id, state: object.state }
  }

  async function deactivateDemoPass() {
    const current = await loadDemo(false)
    if (current.state === 'INACTIVE') return current
    const updated = await request(`genericObject/${current.objectId}`, 'PATCH', { state: 'INACTIVE' })
    checkObject(updated)
    if (updated.state !== 'INACTIVE') throw new Error('Wallet did not confirm deactivation')
    return { ...current, state: updated.state }
  }

  return { checkIssuer, ensureDemoPass: () => loadDemo(true), deactivateDemoPass }
}
