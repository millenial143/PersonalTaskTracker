import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['apps/desktop/src/**/*.test.tsx'],
    setupFiles: ['apps/desktop/src/test-setup.ts'],
    clearMocks: true,
  },
});
