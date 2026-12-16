import test from 'node:test'
import assert from 'node:assert/strict'
import { getInitialFinnConversationId } from '../src/utils/finnActiveChat.js'

const conversations = [{ id: 'newest' }, { id: 'older' }]

test('restores the saved conversation when it is still available', () => {
  assert.equal(getInitialFinnConversationId(conversations, 'older'), 'older')
})

test('falls back to the latest conversation when the saved one is gone', () => {
  assert.equal(getInitialFinnConversationId(conversations, 'deleted'), 'newest')
})

test('opens the latest conversation when no selection has been saved', () => {
  assert.equal(getInitialFinnConversationId(conversations, null), 'newest')
})

test('keeps an explicitly started new chat blank', () => {
  assert.equal(getInitialFinnConversationId(conversations, ''), null)
})

test('returns blank when there are no saved conversations', () => {
  assert.equal(getInitialFinnConversationId([], null), null)
})
