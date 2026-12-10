/**
 * Read-path validation for saved sessions loaded from the cloud. Firestore rules
 * can only spot-check list elements (see firestore.rules), so every transcript
 * line and answer is type-checked here before it reaches the UI.
 */
import type { CoachingAnswer, TranscriptEntry } from '../types';

type Rec = Record<string, unknown>;

const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

export function sanitizeTranscriptEntries(raw: unknown): TranscriptEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: TranscriptEntry[] = [];
  raw.forEach((item, index) => {
    if (!isRecord(item) || typeof item.text !== 'string') return;
    out.push({
      id: str(item.id) || `tr-restored-${index}`,
      timestamp: num(item.timestamp),
      speaker: item.speaker === 'candidate' ? 'candidate' : 'interviewer',
      text: item.text,
      isFinal: typeof item.isFinal === 'boolean' ? item.isFinal : true,
    });
  });
  return out;
}

export function sanitizeCoachingAnswers(raw: unknown): CoachingAnswer[] {
  if (!Array.isArray(raw)) return [];
  const out: CoachingAnswer[] = [];
  raw.forEach((item, index) => {
    if (!isRecord(item) || typeof item.question !== 'string' || typeof item.spokenAnswer !== 'string') {
      return;
    }
    // Keep optional rich sections only when they are objects/arrays of the right kind;
    // their own renderers guard individual fields.
    const optionalObject = (key: string) => (isRecord(item[key]) ? { [key]: item[key] } : {});
    out.push({
      ...optionalObject('codeSnippet'),
      ...optionalObject('starBreakdown'),
      ...optionalObject('architectureDiagram'),
      ...optionalObject('rubricAudit'),
      ...(Array.isArray(item.citations) ? { citations: item.citations.filter(isRecord) } : {}),
      id: str(item.id) || `ans-restored-${index}`,
      timestamp: num(item.timestamp),
      question: item.question,
      category: str(item.category, 'technical'),
      spokenAnswer: item.spokenAnswer,
      keyBullets: strList(item.keyBullets),
      coachingTips: strList(item.coachingTips),
    } as CoachingAnswer);
  });
  return out;
}
