export function getInitialFinnConversationId(conversations, storedId) {
  if (storedId === '') return null
  if (storedId && conversations.some(conversation => conversation.id === storedId)) return storedId
  return conversations[0]?.id ?? null
}
