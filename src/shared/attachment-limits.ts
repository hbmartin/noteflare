/**
 * Sanity ceiling for a multipart upload. "No practical cap" should still be a number
 * an operator can reason about when forecasting R2 spend.
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024 * 1024;
