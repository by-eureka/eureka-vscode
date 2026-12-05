import { createHash } from 'node:crypto';
export interface CandidateSource { file: string; text: string }
export interface CandidateReceipt { status: string; capturedAt: number; hashes: Record<string, string> }
export const sourceHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
/** Capture only controller-owned artifacts before exposing review/apply controls. */
export function candidateReceipt(status: string, sources: CandidateSource[]): CandidateReceipt {
  return { status, capturedAt: Date.now(), hashes: Object.fromEntries(sources.map(s => [s.file, sourceHash(s.text)])) };
}
/** Old/imported candidates have no authenticated receipt and stay uncertified. */
export function checkCandidateReceipt(receipt: CandidateReceipt | undefined, sources: CandidateSource[]): boolean {
  if (!receipt) return false;
  const remaining = new Set(Object.keys(receipt.hashes));
  const matches = sources.every(({ file, text }) => remaining.delete(file) && receipt.hashes[file] === sourceHash(text));
  if (!matches || remaining.size > 0) {
    throw new Error('Candidate changed after capture. Its previous verification status no longer applies. Reverify the modified source before applying it.');
  }
  return receipt.status === 'verified';
}
export function reviewDocumentName(file: string): string { return `${file.replaceAll('/', '_')}.txt`; }
