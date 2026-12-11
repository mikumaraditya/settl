import axios from './axios'

export async function streamFinn(conversationId, body, signal, handle) {
  const url = axios.getUri({ url: '/finn/conversations/' + conversationId + '/stream' })
  const response = await fetch(url, {
    method: 'POST', credentials: 'include', signal,
    headers: { 'Content-Type': 'application/json', 'X-Settl-Request': '1' },
    body: JSON.stringify(body),
  })
  if (response.status === 401) {
    await axios.get('/finn')
    throw new Error('Sign in again to continue.')
  }
  if (!response.ok || !response.body) {
    const error = await response.json().catch(() => ({}))
    throw new Error(error.message || 'Finn could not connect. Try again.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const [event, data] = frame.split('\n')
        if (event?.startsWith('event: ') && data?.startsWith('data: ')) {
          const type = event.slice(7)
          const payload = JSON.parse(data.slice(6))
          if (type === 'error') throw new Error(payload.message)
          handle(type, payload)
          if (type === 'done') return
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
    throw new Error('The reply was interrupted. You can retry.')
  } finally {
    await reader.cancel().catch(() => {})
  }
}
