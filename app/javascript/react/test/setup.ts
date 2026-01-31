import '@testing-library/jest-dom';

// Mock fetch for API calls
global.fetch = vi.fn();

// Mock window.confirm
global.confirm = vi.fn(() => true);

// Reset mocks before each test
beforeEach(() => {
  vi.clearAllMocks();
});
