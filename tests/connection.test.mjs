import assert from 'node:assert/strict'
import test from 'node:test'

import { connectionRejection, routeRejection } from '../host.js'

test('a missing connection service admits', () => {
  assert.equal(connectionRejection(undefined, {}), undefined)
  assert.equal(connectionRejection(null, {}), undefined)
})

test('the 0.3 admit() path wins when both APIs exist', () => {
  const admitted = { admit: () => ({ peer: { id: 'peer-1' } }), requestRejection: () => 401 }
  assert.equal(connectionRejection(admitted, {}), undefined)

  const denied = { admit: () => ({ rejection: 401 }), requestRejection: () => undefined }
  assert.equal(connectionRejection(denied, {}), 401)
})

test('the 0.2 requestRejection() path still works without admit', () => {
  assert.equal(connectionRejection({ requestRejection: () => 403 }, {}), 403)
  assert.equal(connectionRejection({ requestRejection: () => undefined }, {}), undefined)
})

test('a throwing service fails closed and an unknown service admits', () => {
  assert.equal(connectionRejection({ admit: () => { throw new Error('boom') } }, {}), 403)
  assert.equal(connectionRejection({ requestRejection: () => { throw new Error('boom') } }, {}), 403)
  assert.equal(connectionRejection({}, {}), undefined)
})

test('a malformed admit result admits rather than rejecting', () => {
  assert.equal(connectionRejection({ admit: () => undefined }, {}), undefined)
  assert.equal(connectionRejection({ admit: () => null }, {}), undefined)
  assert.equal(connectionRejection({ admit: () => 'peer' }, {}), undefined)
})


test('a 0.3 carrier Peer admits the route before any connection call', () => {
  const throwing = { admit: () => { throw new Error('cannot get property "connection.authentication" without inject') } }
  assert.equal(routeRejection(throwing, {}, { id: 'peer-1' }), undefined)
  assert.equal(routeRejection(undefined, {}, { id: 'peer-1' }), undefined)
})

test('a route without a Peer still uses the connection admission', () => {
  assert.equal(routeRejection({ requestRejection: () => 403 }, {}), 403)
  assert.equal(routeRejection({ admit: () => ({ rejection: 401 }) }, {}, undefined), 401)
  assert.equal(routeRejection(undefined, {}), undefined)
})
