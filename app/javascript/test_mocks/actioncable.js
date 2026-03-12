// Mock for @rails/actioncable in Vitest (package comes from Rails importmap, not npm)
export function createConsumer() {
  return {
    subscriptions: {
      create(_channel, _callbacks) {
        return { unsubscribe() {} }
      }
    },
    disconnect() {}
  }
}
