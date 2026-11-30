import { ApiError } from './api/client';

/**
 * Turns a failed call into one sentence for the person (Story 1.13). The sentence is fixed text
 * chosen from the status and the short code; it never repeats what was typed or what the server
 * said, and it never tells whether an account exists (Story 1.10).
 */
export function describeFailure(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Something went wrong. Try again.';
  if (error.status === 429) {
    return error.retryAfterSeconds === undefined
      ? 'Too many attempts. Wait a moment and try again.'
      : `Too many attempts. Try again in ${error.retryAfterSeconds} seconds.`;
  }
  if (error.status === 0 || error.status === 503) {
    return 'The server is not available right now. Try again in a moment.';
  }
  if (error.status === 403 && (error.code === 'csrf_failed' || error.code === 'origin_mismatch')) {
    return 'Your session is no longer valid. Reload the page and sign in again.';
  }
  if (error.status === 403) return 'You are not allowed to do that.';
  return 'Something went wrong. Try again.';
}

/** A date and time for tables, in the viewer's own locale. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString();
}
