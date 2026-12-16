import test from 'node:test'
import assert from 'node:assert/strict'
import { getDashboardReminder } from '../src/utils/accountReminders.js'

const allMissing = { _id: 'user-1', isEmailVerified: false, upiId: '', googleLinked: false }

test('shows one security reminder first when all account details are missing', () => {
  assert.equal(getDashboardReminder(allMissing).id, 'verification')
})

test('shows the UPI reminder when the email is verified and UPI ID is missing', () => {
  const user = { ...allMissing, isEmailVerified: true }
  const reminder = getDashboardReminder(user)
  assert.equal(reminder.id, 'upi')
  assert.equal(reminder.section, 'upi')
})

test('shows the Google reminder when only Google linking is missing', () => {
  const user = { ...allMissing, isEmailVerified: true, upiId: 'person@oksbi' }
  const reminder = getDashboardReminder(user)
  assert.equal(reminder.id, 'google')
  assert.equal(reminder.section, 'google')
})

test('shows no reminder when all account details are complete', () => {
  const user = { ...allMissing, isEmailVerified: true, upiId: 'person@oksbi', googleLinked: true }
  assert.equal(getDashboardReminder(user), null)
})

test('Later hides the current reminder and shows the next missing item', () => {
  assert.equal(getDashboardReminder(allMissing, { verification: 20_000 }, 10_000).id, 'upi')
})

test('dismissed reminders reappear after their dismissal time expires', () => {
  assert.equal(getDashboardReminder(allMissing, { verification: 10_000 }, 10_000).id, 'verification')
})
