const maximumPasswordBytes = 72
const encoder = new TextEncoder()
const passwordFormat = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/

export const passwordHint = 'Use at least 8 characters with uppercase and lowercase letters, a number, and a symbol. The maximum is 72 bytes.'

export function newPasswordError(password) {
  if (encoder.encode(password).byteLength > maximumPasswordBytes) {
    return 'Use a password of 72 bytes or fewer. Some characters take more than one byte.'
  }
  return passwordFormat.test(password) ? '' : passwordHint
}
