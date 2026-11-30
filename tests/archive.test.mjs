/**
 * Contract tests for the ZIP helper used by session export/import.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { crc32, createZip, readZip } from '../archive.js'

test('crc32 matches the reference checksum', () => {
  assert.equal(crc32(Buffer.from('hello')), 0x3610a686)
  assert.equal(crc32(Buffer.from('')), 0)
})

test('zip round-trips named entries', () => {
  const archive = createZip([
    { name: 'session.json', data: '{"a":1}' },
    { name: 'extra.txt', data: Buffer.from('hello') }
  ])
  const files = readZip(archive)
  assert.equal(files.size, 2)
  assert.equal(files.get('session.json').toString('utf8'), '{"a":1}')
  assert.equal(files.get('extra.txt').toString('utf8'), 'hello')
})

test('readZip rejects non-zip bytes', () => {
  assert.throws(() => readZip(Buffer.from('definitely not a zip file')), /not a ZIP archive/)
})
