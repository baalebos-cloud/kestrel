import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  getFirestore,
  writeBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { auth, firebaseApp, handleFirestoreError, OperationType } from '../firebase';
import firebaseConfig from '../../firebase-applet-config.json';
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
  sanitizeConsultingBrief,
  sanitizeJobDescriptionProfile,
  sanitizeResumeProfile,
} from './profileSanitizer';
import { sanitizeDatasetEntry } from './personalDataset';
import { CLOUD_QUERY_LIMITS, cloudDocKey } from './vaultMerge';
import { sanitizeCoachingAnswers, sanitizeTranscriptEntries } from './sessionSanitizer';

const db = getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function sanitizeDocId(rawId: string, fallbackPrefix: string): string {
  const cleaned = cloudDocKey(rawId);
  if (cleaned.length >= 1 && cleaned.length <= 120) return cleaned;
  return `${fallbackPrefix}-${Date.now()}`;
}

function timestampToMs(val: unknown): number {
  if (val instanceof Timestamp) return val.toMillis();
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return Date.now();
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (!value || maxBytes <= 0) return '';
  if (typeof TextEncoder === 'undefined') return value.slice(0, maxBytes);
  const encoder = new TextEncoder();
  if (encoder.encode(value).length <= maxBytes) return value;
  let out = '';
  let used = 0;
  for (const ch of value) {
    const len = encoder.encode(ch).length;
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

const ensuredParentUids = new Set<string>();

async function ensureParentUserDocForUid(uid: string): Promise<void> {
  if (ensuredParentUids.has(uid)) return;
  const ref = doc(db, 'users', uid);
  const snap = await getDoc(ref);
  if (snap.exists()) {
    ensuredParentUids.add(uid);
    return;
  }
  const user = auth.currentUser;
  if (!user || user.uid !== uid) return;
  await setDoc(ref, {
    uid: user.uid,
    displayName: truncateUtf8(
      user.displayName || user.email?.split('@')[0] || 'Kestrel User',
      160
    ),
    email: truncateUtf8(user.email || '', 254),
    photoUrl: truncateUtf8(user.photoURL || '', 512),
    migratedLocalVault: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  ensuredParentUids.add(uid);
}

export async function ensureUserAccountDoc(user: User): Promise<{ migratedLocalVault: boolean }> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        displayName: truncateUtf8(
          user.displayName || user.email?.split('@')[0] || 'Kestrel User',
          160
        ),
        email: truncateUtf8(user.email || '', 254),
        photoUrl: truncateUtf8(user.photoURL || '', 512),
        migratedLocalVault: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      ensuredParentUids.add(user.uid);
      return { migratedLocalVault: false };
    }
    ensuredParentUids.add(user.uid);
    const data = snap.data();
    return { migratedLocalVault: Boolean(data?.migratedLocalVault) };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function markUserLocalVaultMigrated(uid: string): Promise<void> {
  const path = `users/${uid}`;
  try {
    await ensureParentUserDocForUid(uid);
    await updateDoc(doc(db, 'users', uid), {
      migratedLocalVault: true,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function loadCloudContextDocs(uid: string): Promise<{
  resume: ResumeProfile | null;
  jobDescription: JobDescriptionProfile | null;
  consultingBrief: ConsultingBrief | null;
  overlaySettings: OverlaySettings | null;
}> {
  const path = `users/${uid}/context`;
  try {
    const q = query(
      collection(db, 'users', uid, 'context'),
      where('ownerId', '==', uid),
      limit(10)
    );
    const snap = await getDocs(q);
    let resume: ResumeProfile | null = null;
    let jobDescription: JobDescriptionProfile | null = null;
    let consultingBrief: ConsultingBrief | null = null;
    let overlaySettings: OverlaySettings | null = null;

    snap.forEach((d) => {
      const data = d.data();
      if (d.id === 'resume' && data.payload) {
        resume = sanitizeResumeProfile(data.payload as Record<string, unknown>);
      } else if (d.id === 'jobDescription' && data.payload) {
        jobDescription = sanitizeJobDescriptionProfile(data.payload as Record<string, unknown>);
      } else if (d.id === 'consultingBrief' && data.payload) {
        consultingBrief = sanitizeConsultingBrief(data.payload as Record<string, unknown>);
      } else if (d.id === 'overlaySettings' && data.payload) {
        overlaySettings = data.payload as OverlaySettings;
      }
    });

    return { resume, jobDescription, consultingBrief, overlaySettings };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export type ContextDocKind = 'resume' | 'jobDescription' | 'consultingBrief' | 'overlaySettings';

export async function saveCloudContextDoc(
  uid: string,
  kind: ContextDocKind,
  payload: unknown
): Promise<void> {
  const path = `users/${uid}/context/${kind}`;
  const ref = doc(db, 'users', uid, 'context', kind);
  try {
    if (payload === null) {
      await deleteDoc(ref);
      return;
    }
    const cleanPayload = stripUndefinedDeep(payload) as Record<string, unknown>;
    await ensureParentUserDocForUid(uid);
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        kind,
        payload: cleanPayload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        payload: cleanPayload,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

function toFirestoreDatasetPayload(uid: string, entry: PersonalDatasetEntry) {
  const clean = sanitizeDatasetEntry(entry as unknown as Record<string, unknown>);
  return {
    ownerId: uid,
    entryType: clean.entryType,
    category: clean.category,
    title: truncateUtf8(clean.title, 200) || 'Untitled Entry',
    question: truncateUtf8(clean.question, 1200),
    answer: truncateUtf8(clean.answer, 6000),
    situation: truncateUtf8(clean.situation, 2000),
    task: truncateUtf8(clean.task, 2000),
    action: truncateUtf8(clean.action, 3500),
    result: truncateUtf8(clean.result, 2500),
    companyOrProject: truncateUtf8(clean.companyOrProject, 200),
    pinnedFacts: clean.pinnedFacts.slice(0, 12).map((s) => truncateUtf8(s, 220)).filter(Boolean),
    tags: clean.tags.slice(0, 12).map((s) => truncateUtf8(s, 60)).filter(Boolean),
    triggerPrompts: clean.triggerPrompts.slice(0, 10).map((s) => truncateUtf8(s, 220)).filter(Boolean),
    priorityWeight: clean.priorityWeight,
    ...(clean.embedding && clean.embedding.length > 0
      ? { embedding: clean.embedding.slice(0, 512) }
      : {}),
    ...(clean.embeddingModel ? { embeddingModel: truncateUtf8(clean.embeddingModel, 80) } : {}),
    lexicalTokens: (clean.lexicalTokens || []).slice(0, 64).map((s) => truncateUtf8(s, 60)).filter(Boolean),
  };
}

export async function loadCloudDatasetEntries(uid: string): Promise<PersonalDatasetEntry[]> {
  const path = `users/${uid}/datasetEntries`;
  try {
    const q = query(
      collection(db, 'users', uid, 'datasetEntries'),
      where('ownerId', '==', uid),
      limit(CLOUD_QUERY_LIMITS.datasetEntries)
    );
    const snap = await getDocs(q);
    const list: PersonalDatasetEntry[] = [];
    snap.forEach((d) => {
      const raw = d.data();
      list.push(
        sanitizeDatasetEntry({
          ...raw,
          id: d.id,
          createdAt: timestampToMs(raw.createdAt),
          updatedAt: timestampToMs(raw.updatedAt),
        })
      );
    });
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveCloudDatasetEntry(
  uid: string,
  entry: PersonalDatasetEntry
): Promise<void> {
  const safeId = sanitizeDocId(entry.id, entry.entryType);
  const path = `users/${uid}/datasetEntries/${safeId}`;
  const ref = doc(db, 'users', uid, 'datasetEntries', safeId);
  try {
    await ensureParentUserDocForUid(uid);
    const base = toFirestoreDatasetPayload(uid, entry);
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        ...base,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const { ownerId: _ignoredOwner, ...updatable } = base;
      await updateDoc(ref, {
        ...updatable,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function saveCloudDatasetBatch(
  uid: string,
  entries: PersonalDatasetEntry[]
): Promise<void> {
  const path = `users/${uid}/datasetEntries`;
  try {
    await ensureParentUserDocForUid(uid);

    // Deduplicate by safeId so a single WriteBatch never targets the same document twice
    const deduped = new Map<string, PersonalDatasetEntry>();
    for (const entry of entries) {
      const safeId = sanitizeDocId(entry.id, entry.entryType);
      deduped.set(safeId, entry);
    }
    const items = Array.from(deduped.entries());

    const chunkSize = 35;
    for (let i = 0; i < items.length; i += chunkSize) {
      const chunk = items.slice(i, i + chunkSize);
      const refs = chunk.map(([safeId]) => doc(db, 'users', uid, 'datasetEntries', safeId));
      const existingSnaps = await Promise.all(refs.map((ref) => getDoc(ref)));

      const batch = writeBatch(db);
      for (let j = 0; j < chunk.length; j++) {
        const [, entry] = chunk[j];
        const ref = refs[j];
        const exists = existingSnaps[j]?.exists() ?? false;
        const base = toFirestoreDatasetPayload(uid, entry);

        if (!exists) {
          batch.set(ref, {
            ...base,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          const { ownerId: _ignoredOwner, ...updatable } = base;
          batch.update(ref, {
            ...updatable,
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteCloudDatasetEntry(uid: string, entryId: string): Promise<void> {
  const safeId = sanitizeDocId(entryId, 'ds');
  const path = `users/${uid}/datasetEntries/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'datasetEntries', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function loadCloudSessions(uid: string): Promise<SavedSession[]> {
  const path = `users/${uid}/sessions`;
  try {
    const q = query(
      collection(db, 'users', uid, 'sessions'),
      where('ownerId', '==', uid),
      limit(CLOUD_QUERY_LIMITS.sessions)
    );
    const snap = await getDocs(q);
    const sessions: SavedSession[] = [];
    snap.forEach((d) => {
      const raw = d.data();
      sessions.push({
        id: d.id,
        title: String(raw.title || 'Interview Session'),
        company: String(raw.company || ''),
        role: String(raw.role || ''),
        notes: String(raw.notes || ''),
        transcript: sanitizeTranscriptEntries(raw.transcript),
        answers: sanitizeCoachingAnswers(raw.answers),
        createdAt: timestampToMs(raw.createdAt),
        updatedAt: timestampToMs(raw.updatedAt),
      });
    });
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveCloudSession(uid: string, session: SavedSession): Promise<void> {
  const safeId = sanitizeDocId(session.id, 'sess');
  const path = `users/${uid}/sessions/${safeId}`;
  const ref = doc(db, 'users', uid, 'sessions', safeId);
  try {
    await ensureParentUserDocForUid(uid);
    const cleanTranscript = stripUndefinedDeep(session.transcript.slice(-250));
    const cleanAnswers = stripUndefinedDeep(session.answers.slice(0, 80));
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        title: truncateUtf8(session.title || 'Interview Session', 200) || 'Interview Session',
        company: truncateUtf8(session.company || '', 160),
        role: truncateUtf8(session.role || '', 160),
        notes: truncateUtf8(session.notes || '', 8000),
        transcript: cleanTranscript,
        answers: cleanAnswers,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        title: truncateUtf8(session.title || 'Interview Session', 200) || 'Interview Session',
        company: truncateUtf8(session.company || '', 160),
        role: truncateUtf8(session.role || '', 160),
        notes: truncateUtf8(session.notes || '', 8000),
        transcript: cleanTranscript,
        answers: cleanAnswers,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteCloudSession(uid: string, sessionId: string): Promise<void> {
  const safeId = sanitizeDocId(sessionId, 'sess');
  const path = `users/${uid}/sessions/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'sessions', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function loadCloudChatMessages(uid: string): Promise<ChatMessage[]> {
  const path = `users/${uid}/chatMessages`;
  try {
    const q = query(
      collection(db, 'users', uid, 'chatMessages'),
      where('ownerId', '==', uid),
      limit(CLOUD_QUERY_LIMITS.chatMessages)
    );
    const snap = await getDocs(q);
    const msgs: ChatMessage[] = [];
    snap.forEach((d) => {
      const raw = d.data();
      msgs.push({
        id: d.id,
        role: raw.role === 'assistant' ? 'assistant' : 'user',
        text: String(raw.text || ''),
        timestamp: Number(raw.clientTimestamp || timestampToMs(raw.createdAt)),
        modelUsed: raw.modelUsed ? String(raw.modelUsed) : undefined,
        deepThinking: typeof raw.deepThinking === 'boolean' ? raw.deepThinking : undefined,
      });
    });
    return msgs.sort((a, b) => a.timestamp - b.timestamp);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveCloudChatMessage(uid: string, msg: ChatMessage): Promise<void> {
  const safeId = sanitizeDocId(msg.id, 'msg');
  const path = `users/${uid}/chatMessages/${safeId}`;
  try {
    await ensureParentUserDocForUid(uid);
    const ref = doc(db, 'users', uid, 'chatMessages', safeId);
    const existing = await getDoc(ref);
    const cleanText = truncateUtf8(msg.text || ' ', 16000) || ' ';
    const cleanModel = msg.modelUsed ? truncateUtf8(msg.modelUsed, 120) : undefined;
    if (!existing.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        role: msg.role,
        text: cleanText,
        ...(cleanModel ? { modelUsed: cleanModel } : {}),
        ...(typeof msg.deepThinking === 'boolean' ? { deepThinking: msg.deepThinking } : {}),
        clientTimestamp: msg.timestamp || Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        text: cleanText,
        ...(cleanModel ? { modelUsed: cleanModel } : {}),
        ...(typeof msg.deepThinking === 'boolean' ? { deepThinking: msg.deepThinking } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function clearCloudChatMessages(uid: string, messageIds: string[]): Promise<void> {
  const path = `users/${uid}/chatMessages`;
  try {
    const chunkSize = 40;
    for (let i = 0; i < messageIds.length; i += chunkSize) {
      const batch = writeBatch(db);
      for (const rawId of messageIds.slice(i, i + chunkSize)) {
        const safeId = sanitizeDocId(rawId, 'msg');
        batch.delete(doc(db, 'users', uid, 'chatMessages', safeId));
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
