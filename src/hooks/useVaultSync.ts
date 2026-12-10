import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { User } from 'firebase/auth';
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
  DEFAULT_OVERLAY_SETTINGS,
  inspectLegacyAnonymousVault,
  loadChatHistory,
  loadConsultingBrief,
  loadDatasetEntries,
  loadJobDescription,
  loadLastCloudSyncAt,
  loadOverlaySettings,
  loadResumeProfile,
  loadSavedSessions,
  saveChatHistory,
  saveConsultingBrief,
  saveDatasetEntries,
  saveJobDescription,
  saveLastCloudSyncAt,
  saveOverlaySettings,
  saveResumeProfile,
  saveSessions,
  type LegacyLocalSnapshot,
} from '../utils/localDb';
import {
  ensureUserAccountDoc,
  loadCloudChatMessages,
  loadCloudContextDocs,
  loadCloudDatasetEntries,
  loadCloudSessions,
  saveCloudChatMessage,
  saveCloudContextDoc,
  saveCloudDatasetBatch,
  saveCloudSession,
} from '../utils/cloudVault';
import { CLOUD_QUERY_LIMITS, mergeCollections, mergeSingleton } from '../utils/vaultMerge';

type Setter<T> = Dispatch<SetStateAction<T>>;

export interface VaultSyncTargets {
  setResume: Setter<ResumeProfile | null>;
  setJobDescription: Setter<JobDescriptionProfile | null>;
  setConsultingBrief: Setter<ConsultingBrief | null>;
  setDatasetEntries: Setter<PersonalDatasetEntry[]>;
  setSessions: Setter<SavedSession[]>;
  setChatMessages: Setter<ChatMessage[]>;
  setOverlaySettings: Setter<OverlaySettings>;
  setLegacySnapshot: Setter<LegacyLocalSnapshot | null>;
  setErrorNotice: Setter<string | null>;
}

const byUpdatedAt = (item: { updatedAt: number }) => item.updatedAt;

/**
 * On sign-in: hydrate state from the UID-scoped IndexedDB vault immediately,
 * then reconcile with the private Firestore vault (see utils/vaultMerge) and
 * push anything this device holds that the cloud is missing or has older.
 */
export function useVaultSync(authUser: User | null, targets: VaultSyncTargets): void {
  const {
    setResume,
    setJobDescription,
    setConsultingBrief,
    setDatasetEntries,
    setSessions,
    setChatMessages,
    setOverlaySettings,
    setLegacySnapshot,
    setErrorNotice,
  } = targets;

  useEffect(() => {
    const user = authUser;
    if (!user) return;
    let cancelled = false;
    const uid = user.uid;

    void (async () => {
      try {
        const [
          localResume,
          localJobDesc,
          localBrief,
          localDataset,
          localSessions,
          localChat,
          localSettings,
          lastSyncedAt,
        ] = await Promise.all([
          loadResumeProfile(uid),
          loadJobDescription(uid),
          loadConsultingBrief(uid),
          loadDatasetEntries(uid),
          loadSavedSessions(uid),
          loadChatHistory(uid),
          loadOverlaySettings(uid),
          loadLastCloudSyncAt(uid),
        ]);
        if (cancelled) return;
        setResume(localResume);
        setJobDescription(localJobDesc);
        setConsultingBrief(localBrief);
        setDatasetEntries(localDataset);
        setSessions(localSessions);
        setChatMessages(localChat);
        setOverlaySettings(localSettings);

        if (!navigator.onLine) return;

        const accountStatus = await ensureUserAccountDoc(user);
        if (cancelled) return;

        // Anything changed locally after this instant is newer than this sync.
        const syncStartedAt = Date.now();
        const [cloudCtx, cloudDataset, cloudSessions, cloudChat] = await Promise.all([
          loadCloudContextDocs(uid),
          loadCloudDatasetEntries(uid),
          loadCloudSessions(uid),
          loadCloudChatMessages(uid),
        ]);
        if (cancelled) return;

        // Single documents: last write wins.
        const resume = mergeSingleton(localResume, cloudCtx.resume, byUpdatedAt);
        const jobDescription = mergeSingleton(localJobDesc, cloudCtx.jobDescription, byUpdatedAt);
        const consultingBrief = mergeSingleton(localBrief, cloudCtx.consultingBrief, byUpdatedAt);

        setResume(resume.value);
        setJobDescription(jobDescription.value);
        setConsultingBrief(consultingBrief.value);
        void saveResumeProfile(resume.value, uid);
        void saveJobDescription(jobDescription.value, uid);
        void saveConsultingBrief(consultingBrief.value, uid);

        // Overlay settings carry no timestamp; keep the previous cloud-wins rule.
        if (cloudCtx.overlaySettings) {
          const mergedSettings = { ...DEFAULT_OVERLAY_SETTINGS, ...cloudCtx.overlaySettings };
          setOverlaySettings(mergedSettings);
          void saveOverlaySettings(mergedSettings, uid);
        }

        // Collections: union with last-write-wins and offline-creation detection.
        const dataset = mergeCollections(localDataset, cloudDataset, {
          getId: (e) => e.id,
          getVersion: byUpdatedAt,
          lastSyncedAt,
          cloudTruncated: cloudDataset.length >= CLOUD_QUERY_LIMITS.datasetEntries,
        });
        const sessions = mergeCollections(localSessions, cloudSessions, {
          getId: (s) => s.id,
          getVersion: byUpdatedAt,
          lastSyncedAt,
          cloudTruncated: cloudSessions.length >= CLOUD_QUERY_LIMITS.sessions,
        });
        const chat = mergeCollections(localChat, cloudChat, {
          getId: (m) => m.id,
          getVersion: (m) => m.timestamp,
          lastSyncedAt,
          cloudTruncated: cloudChat.length >= CLOUD_QUERY_LIMITS.chatMessages,
        });

        const mergedDataset = dataset.merged.sort((a, b) => b.updatedAt - a.updatedAt);
        const mergedSessions = sessions.merged.sort((a, b) => b.updatedAt - a.updatedAt);
        const mergedChat = chat.merged.sort((a, b) => a.timestamp - b.timestamp);
        setDatasetEntries(mergedDataset);
        setSessions(mergedSessions);
        setChatMessages(mergedChat);
        void saveDatasetEntries(mergedDataset, uid);
        void saveSessions(mergedSessions, uid);
        void saveChatHistory(mergedChat, uid);

        // Push what the cloud is missing. Failures leave lastSyncedAt untouched,
        // so the same records are retried (not treated as deleted) next time.
        const uploads: Array<Promise<unknown>> = [];
        if (resume.upload && resume.value) uploads.push(saveCloudContextDoc(uid, 'resume', resume.value));
        if (jobDescription.upload && jobDescription.value) {
          uploads.push(saveCloudContextDoc(uid, 'jobDescription', jobDescription.value));
        }
        if (consultingBrief.upload && consultingBrief.value) {
          uploads.push(saveCloudContextDoc(uid, 'consultingBrief', consultingBrief.value));
        }
        if (dataset.toUpload.length > 0) uploads.push(saveCloudDatasetBatch(uid, dataset.toUpload));
        for (const session of sessions.toUpload) uploads.push(saveCloudSession(uid, session));
        for (const message of chat.toUpload) uploads.push(saveCloudChatMessage(uid, message));

        const results = await Promise.allSettled(uploads);
        if (!cancelled && results.every((r) => r.status === 'fulfilled')) {
          await saveLastCloudSyncAt(uid, syncStartedAt);
        }

        if (!accountStatus.migratedLocalVault) {
          const legacy = await inspectLegacyAnonymousVault();
          if (!cancelled && legacy) {
            setLegacySnapshot(legacy);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setErrorNotice(
            err instanceof Error ? err.message : 'Unable to sync your private cloud vault right now.'
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    authUser,
    setResume,
    setJobDescription,
    setConsultingBrief,
    setDatasetEntries,
    setSessions,
    setChatMessages,
    setOverlaySettings,
    setLegacySnapshot,
    setErrorNotice,
  ]);
}
