import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { resetCsrfToken, setUnauthorizedHandler } from '../lib/api';

// The first render of a file includes module transforms; allow slower CI machines.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
  resetCsrfToken();
  setUnauthorizedHandler(null);
  vi.unstubAllGlobals();
  try {
    localStorage.clear();
  } catch {
    // storage unavailable
  }
});
