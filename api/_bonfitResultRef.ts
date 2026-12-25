// C10-R1: resultRef generation and result record storage
// Independent random query reference, mutually exclusive with preview_id

import { randomBytes } from 'node:crypto';

const RESULT_REF_PREFIX = 'rr_';
const RESULT_REF_HEX_LENGTH = 32;

export interface ResultRecord {
  kind: 'bonfit-result';
  resultRef: string;
  subject: string;
  accountId: string;
  bindingId: string;
  month: string;       // YYYY-MM
  date: string;        // YYYY-MM-DD
  op: string;          // add | replace | remove
  status: 'saved' | 'not_saved' | 'pending' | 'unknown';
  committed?: boolean; // strict true only on atomic success
  cacheScope?: string;
  createdAt: number;
  updatedAt: number;
}

export function generateResultRef(): string {
  return RESULT_REF_PREFIX + randomBytes(RESULT_REF_HEX_LENGTH / 2).toString('hex');
}

export function isValidResultRef(ref: string): boolean {
  if (!ref || typeof ref !== 'string') return false;
  if (ref.length !== 3 + RESULT_REF_HEX_LENGTH) return false;
  if (ref.slice(0, 3) !== RESULT_REF_PREFIX) return false;
  const hex = ref.slice(3);
  return /^[0-9a-f]{32}$/.test(hex);
}

export function resultKey(resultRef: string): string {
  return `bonfit:result:${resultRef.toLowerCase()}`;
}

// Preview ID validation (existing pattern from _bonfitTraining.ts)
// Must reject resultRef format to ensure mutual exclusivity
export function isPreviewId(id: string): boolean {
  if (typeof id!=='string') return false;
  // Preview IDs are UUIDs or similar, NOT rr_ prefixed
  // This must reject rr_ format
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
