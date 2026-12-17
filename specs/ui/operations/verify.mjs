// Specification coverage only. No app, provider, session or device is exercised.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const file = path => new URL(path, import.meta.url)
const read = path => readFileSync(file(path), 'utf8')
const journeys = read('README.md')
const session = read('SESSION.md')
const register = read('../../../docs/assurance/TRACEABILITY.md')
const plan = read('../../../docs/MASTER_PLAN.md')
const rows = md => md.split('\n').filter(line => line.startsWith('| '))
  .map(line => line.slice(1, -1).split('|').map(cell => cell.trim()))
const list = cell => cell.split(', ')
const words = cell => cell === '—' ? [] : cell.split(' ')
function table(md, first) {
  const start = md.indexOf('| ' + first + ' |')
  assert.notEqual(start, -1, first)
  const [header, ...body] = rows(md.slice(start).split('\n\n')[0])
  assert.ok(body.length, first)
  for (const row of body) {
    assert.equal(row.length, header.length, row[0])
    assert.ok(row.every(Boolean), row[0])
  }
  return body
}
function exact(actual, expected, label) {
  assert.deepEqual([...actual].sort(), [...expected].sort(), label)
}

const assignments = table(journeys, 'Client')
const tasks = table(journeys, 'Journey')
const extras = table(journeys, 'Case')
const apps = new Set(assignments.map(row => row[1]))
exact(apps, ['security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office'], 'apps')
exact(table(session, 'App').map(row => row[0]), apps, 'interruption pairs')
exact(table(journeys, 'State').map(row => row[0]),
  ['Default', 'Loading', 'Empty', 'Success', 'Error', 'Denied', 'Offline', 'Pending', 'Locked'], 'view states')
exact(table(session, 'Phase').map(row => row[0]),
  ['locked', 'checking', 'active', 'cleaning', 'cleanupFailed', 'revocationPending'], 'shift phases')

const source = new Map(rows(register).map(([id, ...fields]) => [id, fields]))
exact(tasks.map(row => row[0]), Array.from({ length: 9 }, (_, i) => 'W-' + (12 + i)), 'walkthrough')
for (const [id, actor, clients, prds] of tasks) {
  assert.deepEqual([actor, clients, prds], source.get(id)?.slice(1, 4), id + ' scope')
}
exact(assignments.map(row => row[3]), ['ACT-05','ACT-06','ACT-07','ACT-08','ACT-09','ACT-10','ACT-11'], 'actors')
for (const [client, folder, device, actor] of assignments) {
  assert.ok(plan.includes(client + ' | `apps/mobile/' + folder + '/`'), folder)
  assert.equal(device, folder === 'delivery-runner' ? 'phone' : 'tablet')
  const [, surfaces, coverage] = source.get(actor)
  assert.ok(surfaces.includes(client), actor)
  const mobile = coverage.split(' / ')[0].replace(/^A02 /, '')
  const prds = list(mobile).flatMap(part => {
    const [from, to = from] = part.split('–').map(Number)
    return Array.from({ length: to - from + 1 }, (_, i) => String(from + i))
  })
  const duty = [...tasks, ...extras].filter(row => row[1] === actor && list(row[2]).includes(client))
  const covered = new Set(['1', '37', ...duty.flatMap(row => list(row[3]))])
  exact(covered, prds, actor + ' capability coverage')
}

const device = read('../../../tools/ci/device-evidence.mjs')
const checks = table(session, 'CI check').flatMap(row => list(row[0]))
const required = ['maestro', 'nativeIntegrations', 'tabletRotation']
for (const name of ['operatorChecks', 'releaseChecks']) {
  const block = device.split('const ' + name + ' = [')[1].split(']')[0]
  required.push(...Array.from(block.matchAll(/'([^']+)'/g), match => match[1]))
}
exact(checks, required, 'device checks')

const operations = new Set()
const domains = table(session, 'Domain')
exact(domains.map(row => row[0]), [
  'identity-and-tenancy', 'notifications', 'access-and-safety', 'visitors-and-parcels', 'mobility',
  'runner-delivery', 'workplace-services', 'bookings', 'events', 'content-and-community', 'reporting',
], 'domains')
for (const [name, reads, commands, lookup] of domains) {
  const { domain } = await import('@rmz/contracts/' + name)
  assert.equal(domain.name, name)
  if (commands !== '—') assert.notEqual(lookup, '—', name + ' recovery')
  for (const [cell, method] of [[reads, 'GET'], [commands, 'POST'], [lookup, 'GET']]) {
    for (const key of words(cell)) {
      const op = domain.operations[key]
      assert.ok(op && !operations.has(key), name + ' missing or duplicate ' + key)
      operations.add(key)
      assert.equal(op.method, method, key)
      const permission = ['requestOtp', 'verifySignIn'].includes(key) ? 'bootstrap' : key
      assert.equal(op.permission, name + '.' + permission)
      op.input.parse(op.example.input)
      op.output.parse(op.example.output)
      if (key === 'bindNotificationDevice') {
        for (const app of apps) op.input.parse({ ...op.example.input, app })
      }
    }
  }
}
console.log('Specification verified:', apps.size, 'apps,', assignments.length, 'duties,',
  tasks.length, 'journeys,', extras.length, 'additional cases,', operations.size,
  'operation examples across', domains.length, 'domains and', checks.length, 'device check names.')
