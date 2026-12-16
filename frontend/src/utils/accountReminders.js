const reminders = [
  {
    id: 'verification',
    icon: 'mark_email_unread',
    title: 'Verify your email',
    description: 'Confirm your address to recover your account and use shared group features.',
    action: 'Verify email',
    section: 'verification',
  },
  {
    id: 'upi',
    icon: 'qr_code_2',
    title: 'Add your UPI ID',
    description: 'Group members can use it to pay you through their UPI app.',
    action: 'Add UPI ID',
    section: 'upi',
  },
  {
    id: 'google',
    icon: 'account_circle',
    title: 'Link Google for faster sign-in',
    description: 'Your Settl password will still work too.',
    action: 'Link Google',
    section: 'google',
  },
]

export function getDashboardReminder(user, dismissedUntil = {}, now = Date.now()) {
  return reminders.find(reminder => {
    const complete = reminder.id === 'verification' ? user?.isEmailVerified
      : reminder.id === 'upi' ? Boolean(user?.upiId?.trim())
        : user?.googleLinked
    return !complete && Number(dismissedUntil[reminder.id] || 0) <= now
  }) ?? null
}
