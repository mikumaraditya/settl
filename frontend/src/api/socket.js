import { io } from 'socket.io-client'
import axios, { SOCKET_URL } from './axios'

export function createAuthenticatedSocket() {
  return io(SOCKET_URL, {
    autoConnect: false,
    transports: ['websocket', 'polling'],
    tryAllTransports: true,
    auth: async (authenticate) => {
      try {
        // Socket.IO invokes auth again for each new connection.
        const { data } = await axios.post('/auth/socket-ticket')
        authenticate({ ticket: data.ticket })
      } catch {
        authenticate({})
      }
    },
  })
}
