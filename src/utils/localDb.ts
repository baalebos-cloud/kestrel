import type {
  ChatMessage,
  ConsultingBrief,
  JobDescriptionProfile,
  OverlaySettings,
  PersonalDatasetEntry,
  ResumeProfile,
  SavedSession,
} from '../types';
import {
  safeTrimmedString,
  sanitizeConsultingBrief,
  sanitizeJobDescriptionProfile,
  sanitizeResumeProfile,
} from './profileSanitizer';
import { sanitizeDatasetEntry } from './personalDataset';

const DB_NAME = 'kestrel_interview_vault_v1';
const DB_VERSION = 1;
const STORE_KV = 'kv_store';

const KEYS = {
  RESUME: 'resume_profile',
  JOB_DESCRIPTION: 'job_description',
  CONSULTING_BRIEF: 'consulting_brief',
  SESSIONS: 'saved_sessions',
  CHAT: 'coach_chat_history',
  SETTINGS: 'overlay_settings',
  DATASET: 'personal_dataset_entries',
} as const;

function scopedKey(uid: string | null | undefined, key: string): string {
  return uid ? `uid:${uid}:${key}` : key;
}

export const DEFAULT_OVERLAY_SETTINGS: OverlaySettings = {
  stealthOverlayActive: false,
  panicHidden: false,
  opacity: 0.88,
  fontSize: 16,
  compactHeader: false,
  autoDetectQuestions: true,
  deepThinkingDefault: false,
  engagementType: 'interview',
  toggleShortcut: 'Alt+H',
  cloakWorkspaceOnHide: true,
};

export const SAMPLE_RESUME_PROFILE: ResumeProfile = {
  id: 'resume-default',
  fullName: 'Alex Mercer',
  targetRole: 'Senior Full-Stack & Distributed Systems Engineer',
  yearsExperience: '7 years',
  rawText: `Alex Mercer — Senior Software Engineer (7 years)
Core Stack: TypeScript, React, Node.js, Go, PostgreSQL, Redis, Kafka, Kubernetes.
Experience:
- Horizon Cloud (2022–Present): Led real-time telemetry ingestion pipeline handling 45k events/sec; cut p99 API latency from 420ms to 95ms via Redis write-through caching and backpressure queues.
- Meridian Pay (2019–2022): Architected idempotent checkout orchestration across 4 payment processors; eliminated double-charge incidents and improved conversion by 3.4%.`,
  summary:
    'Senior Full-Stack & Distributed Systems Engineer with 7 years of experience scaling high-throughput event pipelines and low-latency web platforms.',
  coreSkills: ['TypeScript', 'React', 'Node.js', 'Go', 'PostgreSQL', 'Redis', 'Kafka', 'Kubernetes'],
  projects: [
    {
      name: 'Horizon Real-Time Telemetry Pipeline',
      impact: 'Scaled to 45k events/sec and reduced p99 latency from 420ms to 95ms',
      techStack: ['Go', 'Kafka', 'Redis', 'Kubernetes'],
    },
    {
      name: 'Meridian Idempotent Checkout',
      impact: 'Eliminated duplicate charge race conditions and lifted conversion by 3.4%',
      techStack: ['TypeScript', 'Node.js', 'PostgreSQL'],
    },
  ],
  updatedAt: Date.now(),
};

export const SEED_SESSIONS: SavedSession[] = [
  {
    id: 'seed-session-1',
    title: 'Distributed Systems & Backend Loop',
    company: 'CloudScale Labs',
    role: 'Senior Systems Engineer',
    createdAt: Date.now() - 86400000 * 2,
    updatedAt: Date.now() - 86400000 * 2,
    transcript: [
      {
        id: 'tr-seed-1',
        timestamp: Date.now() - 86400000 * 2,
        speaker: 'interviewer',
        text: 'How would you design a distributed rate limiter that handles 100k requests per second with minimal latency?',
        isFinal: true,
      },
    ],
    answers: [
      {
        id: 'ans-seed-1',
        timestamp: Date.now() - 86400000 * 2,
        question:
          'How would you design a distributed rate limiter that handles 100k requests per second with minimal latency?',
        category: 'system_design',
        spokenAnswer:
          'I would place the rate limiter at the API gateway edge and use a sliding-window counter backed by Redis Lua scripts so each check-and-increment executes atomically in a single round trip. To keep p99 latency under two milliseconds at 100k RPS, we can shard Redis keys by tenant ID and maintain a small local in-memory token buffer on each gateway node that syncs asynchronously, failing open with telemetry alerts if Redis becomes unreachable.',
        keyBullets: [
          'Enforce at API Gateway before downstream services spend compute',
          'Use atomic Redis Lua script for sliding window accuracy',
          'Shard by user/tenant key and fail-open on Redis timeout',
        ],
        architectureDiagram: {
          title: 'Distributed Edge Rate Limiter',
          nodes: [
            { id: 'c1', label: 'Client Traffic', tier: 'client', detail: '100k RPS' },
            { id: 'e1', label: 'API Gateway', tier: 'edge', detail: 'Local L1 buffer' },
            { id: 's1', label: 'Backend Pool', tier: 'service', detail: 'Stateless APIs' },
            { id: 'd1', label: 'Redis Cluster', tier: 'data', detail: 'Atomic Lua INCR' },
            { id: 'a1', label: 'Metrics Stream', tier: 'async', detail: 'Async audit log' },
          ],
          edges: [
            { from: 'c1', to: 'e1', label: 'HTTPS' },
            { from: 'e1', to: 'd1', label: 'Lua check' },
            { from: 'e1', to: 's1', label: 'Allow' },
            { from: 'e1', to: 'a1', label: '429 telemetry' },
          ],
        },
        coachingTips: [
          'Call out the trade-off between strict global accuracy and sub-2ms local caching.',
        ],
        modelUsed: 'Local Offline Vault',
        deepThinking: false,
        source: 'offline',
      },
    ],
    notes: 'Good practice example for edge caching and Redis Lua atomicity.',
  },
];

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function kvGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openDatabase();
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readonly');
      const store = tx.objectStore(STORE_KV);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    try {
      const raw = localStorage.getItem(`${DB_NAME}:${key}`);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }
}

async function kvSet<T>(key: string, value: T): Promise<void> {
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      const store = tx.objectStore(STORE_KV);
      const req = store.put(value, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    try {
      localStorage.setItem(`${DB_NAME}:${key}`, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors
    }
  }
}

async function kvDelete(key: string): Promise<void> {
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      const store = tx.objectStore(STORE_KV);
      const req = store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    try {
      localStorage.removeItem(`${DB_NAME}:${key}`);
    } catch {
      // Ignore storage errors
    }
  }
}

/**
 * Client time at which the last successful cloud sync for this user started on
 * this device. Used by vaultMerge to tell offline creations from records
 * deleted on another device. Null means this device has never synced.
 */
export async function loadLastCloudSyncAt(uid: string): Promise<number | null> {
  const value = await kvGet<number>(scopedKey(uid, 'lastCloudSyncAt'));
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export async function saveLastCloudSyncAt(uid: string, at: number): Promise<void> {
  await kvSet(scopedKey(uid, 'lastCloudSyncAt'), at);
}

export async function loadResumeProfile(uid?: string | null): Promise<ResumeProfile | null> {
  const saved = await kvGet<ResumeProfile>(scopedKey(uid, KEYS.RESUME));
  return saved ? sanitizeResumeProfile(saved) : null;
}

export async function saveResumeProfile(
  profile: ResumeProfile | null,
  uid?: string | null
): Promise<void> {
  await kvSet(scopedKey(uid, KEYS.RESUME), profile ? sanitizeResumeProfile(profile) : null);
}

export async function loadConsultingBrief(uid?: string | null): Promise<ConsultingBrief | null> {
  const saved = await kvGet<ConsultingBrief>(scopedKey(uid, KEYS.CONSULTING_BRIEF));
  return saved ? sanitizeConsultingBrief(saved) : null;
}

export async function saveConsultingBrief(
  brief: ConsultingBrief | null,
  uid?: string | null
): Promise<void> {
  await kvSet(
    scopedKey(uid, KEYS.CONSULTING_BRIEF),
    brief ? sanitizeConsultingBrief(brief) : null
  );
}

export async function loadJobDescription(
  uid?: string | null
): Promise<JobDescriptionProfile | null> {
  const saved = await kvGet<JobDescriptionProfile>(scopedKey(uid, KEYS.JOB_DESCRIPTION));
  return saved ? sanitizeJobDescriptionProfile(saved) : null;
}

export async function saveJobDescription(
  jd: JobDescriptionProfile | null,
  uid?: string | null
): Promise<void> {
  await kvSet(
    scopedKey(uid, KEYS.JOB_DESCRIPTION),
    jd ? sanitizeJobDescriptionProfile(jd) : null
  );
}

export async function loadSavedSessions(uid?: string | null): Promise<SavedSession[]> {
  const existing = await kvGet<SavedSession[]>(scopedKey(uid, KEYS.SESSIONS));
  if (existing === null) {
    return uid ? [] : SEED_SESSIONS;
  }
  return existing;
}

export async function saveSessions(
  sessions: SavedSession[],
  uid?: string | null
): Promise<void> {
  await kvSet(scopedKey(uid, KEYS.SESSIONS), sessions);
}

export async function loadChatHistory(uid?: string | null): Promise<ChatMessage[]> {
  return (await kvGet<ChatMessage[]>(scopedKey(uid, KEYS.CHAT))) ?? [];
}

export async function saveChatHistory(
  messages: ChatMessage[],
  uid?: string | null
): Promise<void> {
  await kvSet(scopedKey(uid, KEYS.CHAT), messages);
}

export async function loadDatasetEntries(uid?: string | null): Promise<PersonalDatasetEntry[]> {
  const saved = await kvGet<PersonalDatasetEntry[]>(scopedKey(uid, KEYS.DATASET));
  if (!Array.isArray(saved)) return [];
  return saved.map((e) => sanitizeDatasetEntry(e as unknown as Record<string, unknown>));
}

export async function saveDatasetEntries(
  entries: PersonalDatasetEntry[],
  uid?: string | null
): Promise<void> {
  await kvSet(scopedKey(uid, KEYS.DATASET), entries);
}

export async function loadOverlaySettings(uid?: string | null): Promise<OverlaySettings> {
  const saved = await kvGet<OverlaySettings>(scopedKey(uid, KEYS.SETTINGS));
  const merged = saved ? { ...DEFAULT_OVERLAY_SETTINGS, ...saved } : DEFAULT_OVERLAY_SETTINGS;
  return {
    ...merged,
    toggleShortcut:
      safeTrimmedString(merged.toggleShortcut) || DEFAULT_OVERLAY_SETTINGS.toggleShortcut,
  };
}

export async function saveOverlaySettings(
  settings: OverlaySettings,
  uid?: string | null
): Promise<void> {
  await kvSet(scopedKey(uid, KEYS.SETTINGS), settings);
}

export interface LegacyLocalSnapshot {
  resume: ResumeProfile | null;
  jobDescription: JobDescriptionProfile | null;
  consultingBrief: ConsultingBrief | null;
  sessions: SavedSession[];
  chatMessages: ChatMessage[];
  datasetEntries: PersonalDatasetEntry[];
}

export async function inspectLegacyAnonymousVault(): Promise<LegacyLocalSnapshot | null> {
  const [resume, jobDescription, consultingBrief, sessions, chatMessages, datasetEntries] =
    await Promise.all([
      loadResumeProfile(null),
      loadJobDescription(null),
      loadConsultingBrief(null),
      kvGet<SavedSession[]>(KEYS.SESSIONS),
      loadChatHistory(null),
      loadDatasetEntries(null),
    ]);

  const nonSeedSessions = Array.isArray(sessions)
    ? sessions.filter((s) => s.id !== 'seed-session-1')
    : [];

  const hasContent =
    Boolean(resume) ||
    Boolean(jobDescription) ||
    Boolean(consultingBrief) ||
    nonSeedSessions.length > 0 ||
    chatMessages.length > 0 ||
    datasetEntries.length > 0;

  if (!hasContent) return null;

  return {
    resume,
    jobDescription,
    consultingBrief,
    sessions: nonSeedSessions,
    chatMessages,
    datasetEntries,
  };
}

export async function clearLegacyAnonymousVault(): Promise<void> {
  await Promise.all([
    kvDelete(KEYS.RESUME),
    kvDelete(KEYS.JOB_DESCRIPTION),
    kvDelete(KEYS.CONSULTING_BRIEF),
    kvDelete(KEYS.SESSIONS),
    kvDelete(KEYS.CHAT),
    kvDelete(KEYS.DATASET),
  ]);
}
