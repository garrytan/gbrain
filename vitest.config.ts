import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./app/javascript/react/test/setup.ts'],
    include: [
      'app/javascript/react/**/*.test.{ts,tsx}',
      'app/javascript/controllers/**/*.test.{js,ts}',
      'app/javascript/utils/**/*.test.{js,ts}',
    ],
  },
});
