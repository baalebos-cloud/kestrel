import type {
  ChatMessage,
  ConsultingBrief,
  JobDescriptionProfile,
  OverlaySettings,
  ResumeProfile,
  SavedSession,
} from '../types';
import {
  safeTrimmedString,
  sanitizeConsultingBrief,
  sanitizeJobDescriptionProfile,
  sanitizeResumeProfile,
} from './profileSanitizer';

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
} as const;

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

export async function loadResumeProfile(): Promise<ResumeProfile | null> {
  const saved = await kvGet<ResumeProfile>(KEYS.RESUME);
  return saved ? sanitizeResumeProfile(saved) : null;
}

export async function saveResumeProfile(profile: ResumeProfile | null): Promise<void> {
  await kvSet(KEYS.RESUME, profile ? sanitizeResumeProfile(profile) : null);
}

export async function loadConsultingBrief(): Promise<ConsultingBrief | null> {
  const saved = await kvGet<ConsultingBrief>(KEYS.CONSULTING_BRIEF);
  return saved ? sanitizeConsultingBrief(saved) : null;
}

export async function saveConsultingBrief(brief: ConsultingBrief | null): Promise<void> {
  await kvSet(KEYS.CONSULTING_BRIEF, brief ? sanitizeConsultingBrief(brief) : null);
}

export async function loadJobDescription(): Promise<JobDescriptionProfile | null> {
  const saved = await kvGet<JobDescriptionProfile>(KEYS.JOB_DESCRIPTION);
  return saved ? sanitizeJobDescriptionProfile(saved) : null;
}

export async function saveJobDescription(jd: JobDescriptionProfile | null): Promise<void> {
  await kvSet(KEYS.JOB_DESCRIPTION, jd ? sanitizeJobDescriptionProfile(jd) : null);
}

export async function loadSavedSessions(): Promise<SavedSession[]> {
  const existing = await kvGet<SavedSession[]>(KEYS.SESSIONS);
  if (existing === null) {
    await kvSet(KEYS.SESSIONS, SEED_SESSIONS);
    return SEED_SESSIONS;
  }
  return existing;
}

export async function saveSessions(sessions: SavedSession[]): Promise<void> {
  await kvSet(KEYS.SESSIONS, sessions);
}

export async function loadChatHistory(): Promise<ChatMessage[]> {
  return (await kvGet<ChatMessage[]>(KEYS.CHAT)) ?? [];
}

export async function saveChatHistory(messages: ChatMessage[]): Promise<void> {
  await kvSet(KEYS.CHAT, messages);
}

export async function loadOverlaySettings(): Promise<OverlaySettings> {
  const saved = await kvGet<OverlaySettings>(KEYS.SETTINGS);
  const merged = saved ? { ...DEFAULT_OVERLAY_SETTINGS, ...saved } : DEFAULT_OVERLAY_SETTINGS;
  return {
    ...merged,
    toggleShortcut:
      safeTrimmedString(merged.toggleShortcut) || DEFAULT_OVERLAY_SETTINGS.toggleShortcut,
  };
}

export async function saveOverlaySettings(settings: OverlaySettings): Promise<void> {
  await kvSet(KEYS.SETTINGS, settings);
}
