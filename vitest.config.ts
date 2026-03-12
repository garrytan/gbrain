import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      lib: path.resolve(__dirname, 'app/javascript/lib'),
      utils: path.resolve(__dirname, 'app/javascript/utils'),
      '@rails/actioncable': path.resolve(__dirname, 'app/javascript/test_mocks/actioncable.js'),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./app/javascript/react/test/setup.ts'],
    include: [
      'app/javascript/react/**/*.test.{ts,tsx}',
      'app/javascript/controllers/**/*.test.{js,ts}',
      'app/javascript/utils/**/*.test.{js,ts}',
      'app/javascript/lib/**/*.test.{js,ts}',
    ],
  },
});
