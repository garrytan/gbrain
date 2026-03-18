import '@testing-library/jest-dom';

// Default fetch mock that returns a Promise (not undefined).
// Tests override with mockResolvedValueOnce / mockImplementation as needed.
// Without this, components calling fetch().then() without a per-test mock crash with
// "Cannot read properties of undefined (reading 'then')".
const defaultFetchImpl = () => Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
global.fetch = vi.fn(defaultFetchImpl);

// Mock window.confirm
global.confirm = vi.fn(() => true);

// Mock scrollIntoView (not available in jsdom)
Element.prototype.scrollIntoView = vi.fn();

// Reset mocks before each test, then restore safe defaults
beforeEach(() => {
  vi.clearAllMocks();
  if (typeof localStorage !== 'undefined' && localStorage.clear) localStorage.clear();
  // Restore default fetch after clearAllMocks wiped the implementation
  vi.mocked(global.fetch).mockImplementation(defaultFetchImpl);
});
