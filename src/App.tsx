import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  BookmarkCheck,
  Database,
  FileAudio,
  FileUser,
  Headphones,
  MessageSquare,
  Mic,
  MicOff,
  MonitorSpeaker,
  Send,
  Sparkles,
} from 'lucide-react';
import type {
  ChatMessage,
  CoachingAnswer,
  ConsultingBrief,
  EngagementType,
  InterviewMode,
  JobDescriptionProfile,
  OverlaySettings,
  ResumeProfile,
  SavedSession,
  TranscriptEntry,
} from './types';
import {
  DEFAULT_OVERLAY_SETTINGS,
  loadChatHistory,
  loadConsultingBrief,
  loadJobDescription,
  loadOverlaySettings,
  loadResumeProfile,
  loadSavedSessions,
  saveChatHistory,
  saveConsultingBrief,
  saveJobDescription,
  saveOverlaySettings,
  saveResumeProfile,
  saveSessions,
} from './utils/localDb';
import {
  detectCompletedQuestion,
  normalizeCoachingAnswer,
  similarityRatio,
} from './utils/questionDetector';
import { buildOfflineCoachingAnswer } from './utils/offlineVault';
import { getQuickPromptsForEngagement } from './utils/consultingPrep';
import { computeResumeJobOverlap } from './utils/jobDescription';
import { DEFAULT_TOGGLE_SHORTCUT, matchesShortcut } from './utils/shortcutMatcher';
import { useLiveTranscription } from './hooks/useAudioPipeline';
import { useOnlineStatus } from './hooks/usePWAInstall';
import { StealthOverlayHud } from './components/StealthOverlayHud';
import { ResumePanel } from './components/ResumePanel';
import { CoachingChatPanel } from './components/CoachingChatPanel';
import { OfflineVaultPanel } from './components/OfflineVaultPanel';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';

type ActiveTab = 'overlay' | 'chat' | 'resume' | 'vault';

export default function App() {
  const isOnline = useOnlineStatus();

  const [activeTab, setActiveTab] = useState<ActiveTab>('overlay');
  const [mode, setMode] = useState<InterviewMode>('auto');
  const [resume, setResume] = useState<ResumeProfile | null>(null);
  const [jobDescription, setJobDescription] = useState<JobDescriptionProfile | null>(null);
  const [consultingBrief, setConsultingBrief] = useState<ConsultingBrief | null>(null);
  const [sessions, setSessions] = useState<SavedSession[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [overlaySettings, setOverlaySettings] = useState<OverlaySettings>(
    DEFAULT_OVERLAY_SETTINGS
  );
  const engagementType: EngagementType = overlaySettings.engagementType || 'interview';
  const quickPrompts = getQuickPromptsForEngagement(engagementType, consultingBrief);

  // Live session state
  const [sessionTitle, setSessionTitle] = useState('Live Interview Session');
  const [sessionCompany, setSessionCompany] = useState('');
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [interimText, setInterimText] = useState('');
  const [currentAnswer, setCurrentAnswer] = useState<CoachingAnswer | null>(null);
  const [activeQuestion, setActiveQuestion] = useState<string | null>(null);
  const [streamingAnswerText, setStreamingAnswerText] = useState('');
  const [answerHistory, setAnswerHistory] = useState<CoachingAnswer[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isTranscribingFile, setIsTranscribingFile] = useState(false);
  const [manualQuestion, setManualQuestion] = useState('');
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [isRecordingShortcut, setIsRecordingShortcut] = useState(false);
  const [scratchpadNotes, setScratchpadNotes] = useState('');
  const [cloudCapabilities, setCloudCapabilities] = useState<{
    hasGemini: boolean;
    hasGroq: boolean;
    hasOpenAi: boolean;
  } | null>(null);

  const audioFileInputRef = useRef<HTMLInputElement | null>(null);
  const transcriptContainerRef = useRef<HTMLDivElement | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const interimFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastProcessedTextRef = useRef<string>('');
  const isDetectingQuestionRef = useRef(false);
  const answeredQuestionsRef = useRef<string[]>([]);
  const isGeneratingRef = useRef(false);
  isGeneratingRef.current = isGenerating;
  const activeQuestionRef = useRef<string | null>(null);
  activeQuestionRef.current = activeQuestion;
  const transcriptRef = useRef<TranscriptEntry[]>([]);
  transcriptRef.current = transcript;

  useEffect(() => {
    const container = transcriptContainerRef.current;
    if (!container) return;
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    container.scrollTo({
      top: container.scrollHeight,
      behavior: prefersReduced ? 'auto' : 'smooth',
    });
  }, [transcript.length, interimText]);

  // Hydrate local IndexedDB on boot
  useEffect(() => {
    void (async () => {
      const [
        loadedResume,
        loadedJobDescription,
        loadedBrief,
        loadedSessions,
        loadedChat,
        loadedSettings,
      ] = await Promise.all([
        loadResumeProfile(),
        loadJobDescription(),
        loadConsultingBrief(),
        loadSavedSessions(),
        loadChatHistory(),
        loadOverlaySettings(),
      ]);
      setResume(loadedResume);
      setJobDescription(loadedJobDescription);
      setConsultingBrief(loadedBrief);
      setSessions(loadedSessions);
      setChatMessages(loadedChat);
      setOverlaySettings(loadedSettings);
    })();

    void (async () => {
      try {
        const res = await fetch('/api/health');
        if (!res.ok) return;
        const data = (await res.json()) as {
          hasKey?: boolean;
          hasGroqKey?: boolean;
          hasOpenAiKey?: boolean;
        };
        setCloudCapabilities({
          hasGemini: Boolean(data.hasKey),
          hasGroq: Boolean(data.hasGroqKey),
          hasOpenAi: Boolean(data.hasOpenAiKey),
        });
      } catch {
        // Keep default status label silently
      }
    })();
  }, []);

  const updateOverlaySettings = useCallback((patch: Partial<OverlaySettings>) => {
    setOverlaySettings((prev) => {
      const next = { ...prev, ...patch };
      void saveOverlaySettings(next);
      return next;
    });
  }, []);

  const handleChangeEngagementType = useCallback(
    (next: EngagementType) => {
      setMode('auto');
      updateOverlaySettings({ engagementType: next });
      setSessionTitle((prev) =>
        next === 'consulting' && prev === 'Live Interview Session'
          ? 'Live Consulting Call'
          : next === 'interview' && prev === 'Live Consulting Call'
          ? 'Live Interview Session'
          : prev
      );
    },
    [updateOverlaySettings]
  );

  const handleSaveResume = useCallback((next: ResumeProfile | null) => {
    setResume(next);
    void saveResumeProfile(next);
  }, []);

  const handleSaveJobDescription = useCallback((next: JobDescriptionProfile | null) => {
    setJobDescription(next);
    void saveJobDescription(next);
    if (next?.companyName) {
      setSessionCompany((prev) => (prev.trim() ? prev : next.companyName));
    }
  }, []);

  const handleSaveConsultingBrief = useCallback((next: ConsultingBrief | null) => {
    setConsultingBrief(next);
    void saveConsultingBrief(next);
  }, []);

  const handleUpdateChat = useCallback((next: ChatMessage[]) => {
    setChatMessages(next);
    void saveChatHistory(next);
  }, []);

  const requestAnswerForQuestion = useCallback(
    async (questionText: string, overrideDeepThinking?: boolean) => {
      const cleanQ = questionText.trim();
      if (!cleanQ) return;

      streamAbortRef.current?.abort();
      setErrorNotice(null);
      setActiveQuestion(cleanQ);
      setStreamingAnswerText('');
      setIsGenerating(true);

      if (!answeredQuestionsRef.current.includes(cleanQ)) {
        answeredQuestionsRef.current = [...answeredQuestionsRef.current, cleanQ];
      }

      const useDeep = overrideDeepThinking ?? overlaySettings.deepThinkingDefault;

      // Offline fallback works seamlessly without internet
      if (!isOnline) {
        const offlineAns = buildOfflineCoachingAnswer(cleanQ, sessions, resume, jobDescription);
        setCurrentAnswer(offlineAns);
        setAnswerHistory((prev) => [offlineAns, ...prev]);
        setIsGenerating(false);
        return;
      }

      const controller = new AbortController();
      streamAbortRef.current = controller;
      const initialTimeoutMs = useDeep ? 50000 : 35000;
      let timeoutId = setTimeout(() => controller.abort(), initialTimeoutMs);
      const resetWatchdog = (ms: number) => {
        clearTimeout(timeoutId);
        timeoutId = setTimeout(() => controller.abort(), ms);
      };

      const startedAt = performance.now();
      let firstTokenMs: number | undefined;
      let streamedText = '';
      let promotedAnswerId: string | null = null;
      let doneReceived = false;

      try {
        const res = await fetch('/api/interview/answer-stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            question: cleanQ,
            mode,
            resume,
            jobDescription,
            engagementType,
            consultingBrief,
            deepThinking: useDeep,
            conversationContext: transcriptRef.current.slice(-6).map((t) => t.text),
          }),
        });
        if (!res.ok || !res.body) {
          let errMsg = 'Failed to generate coaching answer.';
          try {
            const errJson = (await res.json()) as { error?: string };
            if (errJson?.error) errMsg = errJson.error;
          } catch {
            // Keep default error message
          }
          throw new Error(errMsg);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            if (!frame.trim()) continue;
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length === 0) continue;
            const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;

            if (eventName === 'ping') {
              const elapsed = performance.now() - startedAt;
              const maxWaitMs = useDeep ? 55000 : 42000;
              if (elapsed < maxWaitMs) {
                resetWatchdog(Math.min(15000, maxWaitMs - elapsed));
              }
            } else if (eventName === 'chunk') {
              resetWatchdog(18000);
              const textPart = String(payload.text || '');
              if (textPart) {
                if (firstTokenMs === undefined && textPart.trim().length > 0) {
                  firstTokenMs = Math.round(performance.now() - startedAt);
                }
                streamedText += textPart;
                setStreamingAnswerText(streamedText);
              }
            } else if (eventName === 'spoken_done') {
              resetWatchdog(10000);
              const spokenSoFar = String(payload.spokenAnswer || streamedText).trim();
              if (spokenSoFar) {
                const spokenMs = Math.round(performance.now() - startedAt);
                const partial = normalizeCoachingAnswer(
                  {
                    question: cleanQ,
                    category: payload.category,
                    spokenAnswer: spokenSoFar,
                  },
                  cleanQ,
                  String(
                    payload.modelUsed || (useDeep ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite')
                  ),
                  Boolean(payload.deepThinking),
                  'live'
                );
                const withTiming: CoachingAnswer = {
                  ...partial,
                  firstTokenMs: firstTokenMs ?? spokenMs,
                  totalMs: spokenMs,
                };
                promotedAnswerId = withTiming.id;
                setCurrentAnswer(withTiming);
                setAnswerHistory((prev) => [withTiming, ...prev]);
                setStreamingAnswerText('');
                setIsGenerating(false);
              }
            } else if (eventName === 'done') {
              const totalMs = Math.round(performance.now() - startedAt);
              const normalized = normalizeCoachingAnswer(
                (payload.answer as Record<string, unknown>) || { spokenAnswer: streamedText },
                cleanQ,
                String(
                  payload.modelUsed || (useDeep ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite')
                ),
                Boolean(payload.deepThinking),
                'live'
              );
              const withTiming: CoachingAnswer = {
                ...normalized,
                ...(promotedAnswerId ? { id: promotedAnswerId } : {}),
                firstTokenMs: firstTokenMs ?? totalMs,
                totalMs,
              };
              setCurrentAnswer(withTiming);
              if (promotedAnswerId) {
                setAnswerHistory((prev) =>
                  prev.map((item) => (item.id === promotedAnswerId ? withTiming : item))
                );
              } else {
                setAnswerHistory((prev) => [withTiming, ...prev]);
              }
              doneReceived = true;
            } else if (eventName === 'error') {
              throw new Error(String(payload.error || 'Live stream interrupted.'));
            }
          }
        }

        if (!doneReceived && !promotedAnswerId && streamedText.trim().length > 0) {
          const totalMs = Math.round(performance.now() - startedAt);
          const partial = normalizeCoachingAnswer(
            { spokenAnswer: streamedText.trim() },
            cleanQ,
            useDeep ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite',
            useDeep,
            'live'
          );
          const withTiming: CoachingAnswer = {
            ...partial,
            firstTokenMs: firstTokenMs ?? totalMs,
            totalMs,
          };
          setCurrentAnswer(withTiming);
          setAnswerHistory((prev) => [withTiming, ...prev]);
        }
      } catch (err) {
        clearTimeout(timeoutId);
        // Ignore superseded requests cleanly regardless of error type
        if (streamAbortRef.current !== controller || controller.signal.aborted) {
          if (streamAbortRef.current !== controller) {
            return;
          }
        }
        // Preserve already streamed live output rather than discarding it for offline fallback
        if (streamedText.trim().length > 0 && !promotedAnswerId) {
          const totalMs = Math.round(performance.now() - startedAt);
          const rescued = normalizeCoachingAnswer(
            { spokenAnswer: streamedText.trim() },
            cleanQ,
            useDeep ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite',
            useDeep,
            'live'
          );
          const withTiming: CoachingAnswer = {
            ...rescued,
            firstTokenMs: firstTokenMs ?? totalMs,
            totalMs,
          };
          setCurrentAnswer(withTiming);
          setAnswerHistory((prev) => [withTiming, ...prev]);
        } else if (!promotedAnswerId) {
          // Automatic non-streaming fallback if SSE transport stalled/failed before first token
          try {
            const directRes = await fetch('/api/interview/answer', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(useDeep ? 30000 : 22000),
              body: JSON.stringify({
                question: cleanQ,
                mode,
                resume,
                jobDescription,
                engagementType,
                consultingBrief,
                deepThinking: useDeep,
                conversationContext: transcriptRef.current.slice(-6).map((t) => t.text),
              }),
            });
            if (streamAbortRef.current !== controller) return;
            if (directRes.ok) {
              const directData = (await directRes.json()) as {
                answer?: Record<string, unknown>;
                modelUsed?: string;
                deepThinking?: boolean;
              };
              if (streamAbortRef.current !== controller) return;
              if (directData.answer) {
                const totalMs = Math.round(performance.now() - startedAt);
                const recovered = normalizeCoachingAnswer(
                  directData.answer,
                  cleanQ,
                  String(
                    directData.modelUsed ||
                      (useDeep ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite')
                  ),
                  Boolean(directData.deepThinking),
                  'live'
                );
                const withTiming: CoachingAnswer = {
                  ...recovered,
                  firstTokenMs: totalMs,
                  totalMs,
                };
                setCurrentAnswer(withTiming);
                setAnswerHistory((prev) => [withTiming, ...prev]);
                return;
              }
            }
          } catch {
            if (streamAbortRef.current !== controller) return;
          }

          if (streamAbortRef.current !== controller) return;
          const msg =
            err instanceof Error && err.name === 'AbortError'
              ? 'Live response timed out.'
              : err instanceof Error
              ? err.message
              : 'Live API unreachable.';
          setErrorNotice(`${msg} Showing local offline synthesis.`);
          const fallbackAns = buildOfflineCoachingAnswer(cleanQ, sessions, resume, jobDescription);
          setCurrentAnswer(fallbackAns);
          setAnswerHistory((prev) => [fallbackAns, ...prev]);
        }
      } finally {
        clearTimeout(timeoutId);
        if (streamAbortRef.current === controller) {
          setStreamingAnswerText('');
          setIsGenerating(false);
        }
      }
    },
    [
      consultingBrief,
      engagementType,
      isOnline,
      jobDescription,
      mode,
      overlaySettings.deepThinkingDefault,
      resume,
      sessions,
    ]
  );

  // Automatic question detection pipeline when final or settled speech chunks arrive
  const processNewTranscriptChunk = useCallback(
    async (text: string) => {
      const clean = text.trim();
      if (!clean) return;

      if (interimFlushTimerRef.current) {
        clearTimeout(interimFlushTimerRef.current);
        interimFlushTimerRef.current = null;
      }

      // Prevent double-processing if interim timer and final event fire for identical speech
      if (clean.toLowerCase() === lastProcessedTextRef.current.toLowerCase()) {
        setInterimText('');
        return;
      }
      lastProcessedTextRef.current = clean;

      const entry: TranscriptEntry = {
        id: `tr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
        speaker: 'interviewer',
        text: clean,
        isFinal: true,
      };

      const updatedTranscript = [...transcriptRef.current, entry];
      setTranscript(updatedTranscript);
      setInterimText('');

      if (!overlaySettings.autoDetectQuestions) return;

      const recentChunks = updatedTranscript.slice(-4).map((t) => t.text);
      const localCandidate = detectCompletedQuestion(
        recentChunks,
        answeredQuestionsRef.current
      );

      if (localCandidate) {
        if (
          isGeneratingRef.current &&
          activeQuestionRef.current &&
          similarityRatio(activeQuestionRef.current, localCandidate) >= 0.65
        ) {
          return;
        }
        await requestAnswerForQuestion(localCandidate);
        return;
      }

      // Secondary AI question boundary check when online across the rolling spoken window
      const rollingWordCount = recentChunks.join(' ').trim().split(/\s+/).filter(Boolean).length;
      if (isOnline && rollingWordCount >= 5 && !isDetectingQuestionRef.current) {
        isDetectingQuestionRef.current = true;
        try {
          const res = await fetch('/api/interview/detect-question', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(5500),
            body: JSON.stringify({
              transcriptWindow: recentChunks.join(' '),
              recentlyAnswered: answeredQuestionsRef.current.slice(-6),
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              hasNewQuestion?: boolean;
              question?: string;
            };
            if (data.hasNewQuestion && data.question) {
              if (
                isGeneratingRef.current &&
                activeQuestionRef.current &&
                similarityRatio(activeQuestionRef.current, data.question) >= 0.65
              ) {
                return;
              }
              await requestAnswerForQuestion(data.question);
            }
          }
        } catch {
          // Silent fallback
        } finally {
          isDetectingQuestionRef.current = false;
        }
      }
    },
    [isOnline, overlaySettings.autoDetectQuestions, requestAnswerForQuestion]
  );

  const liveAudio = useLiveTranscription({
    onInterimText: (text) => {
      setInterimText(text);
      if (interimFlushTimerRef.current) {
        clearTimeout(interimFlushTimerRef.current);
      }
      const trimmed = text.trim();
      if (
        overlaySettings.autoDetectQuestions &&
        trimmed.split(/\s+/).filter(Boolean).length >= 5
      ) {
        interimFlushTimerRef.current = setTimeout(() => {
          void processNewTranscriptChunk(trimmed);
        }, 1500);
      }
    },
    onFinalText: (text) => {
      void processNewTranscriptChunk(text);
    },
    onError: (msg) => setErrorNotice(msg),
  });

  useEffect(() => {
    return () => {
      if (interimFlushTimerRef.current) {
        clearTimeout(interimFlushTimerRef.current);
      }
    };
  }, []);

  // Global custom command shortcut to cloak/uncloak workspace or HUD cleanly
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (isRecordingShortcut) return;
      const combo = overlaySettings.toggleShortcut || DEFAULT_TOGGLE_SHORTCUT;
      if (matchesShortcut(e, combo)) {
        e.preventDefault();
        updateOverlaySettings({ panicHidden: !overlaySettings.panicHidden });
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [
    isRecordingShortcut,
    overlaySettings.panicHidden,
    overlaySettings.toggleShortcut,
    updateOverlaySettings,
  ]);

  const handleAudioFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorNotice(null);
    setStatusNotice(null);

    if (!isOnline) {
      setErrorNotice('Audio file transcription requires an internet connection.');
      return;
    }

    setIsTranscribingFile(true);
    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64 = btoa(binary);

      const res = await fetch('/api/interview/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: base64,
          mimeType: file.type || 'audio/mp3',
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Audio transcription failed.');
      }
      if (data.transcript) {
        setStatusNotice(`Transcribed via ${data.modelUsed}.`);
        await processNewTranscriptChunk(data.transcript);
      } else {
        setStatusNotice('No speech detected in uploaded audio.');
      }
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : 'Unable to transcribe audio file.');
    } finally {
      setIsTranscribingFile(false);
      if (audioFileInputRef.current) audioFileInputRef.current.value = '';
    }
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualQuestion.trim();
    if (!trimmed) {
      setErrorNotice('Enter an interviewer question or prompt first.');
      return;
    }
    setManualQuestion('');
    const entry: TranscriptEntry = {
      id: `tr-${Date.now()}`,
      timestamp: Date.now(),
      speaker: 'interviewer',
      text: trimmed,
      isFinal: true,
    };
    setTranscript((prev) => [...prev, entry]);
    await requestAnswerForQuestion(trimmed);
  };

  const handleSaveCurrentSession = () => {
    if (transcript.length === 0 && answerHistory.length === 0) {
      setErrorNotice('Capture at least one question or transcript line before saving.');
      return;
    }
    const now = Date.now();
    const newSession: SavedSession = {
      id: `sess-${now}`,
      title: sessionTitle.trim() || 'Live Interview Session',
      company: sessionCompany.trim() || 'Personal Practice',
      role: resume?.targetRole || 'Software Engineer',
      createdAt: now,
      updatedAt: now,
      transcript,
      answers: answerHistory,
      notes: '',
    };
    const next = [newSession, ...sessions];
    setSessions(next);
    void saveSessions(next);
    setStatusNotice('Session saved securely to local Offline Vault.');
  };

  const handleDeleteSession = (id: string) => {
    const next = sessions.filter((s) => s.id !== id);
    setSessions(next);
    void saveSessions(next);
  };

  const handlePracticeFromVault = (question: string) => {
    setActiveTab('overlay');
    setManualQuestion(question);
    void requestAnswerForQuestion(question);
  };

  const togglePrimaryListening = () => {
    setErrorNotice(null);
    if (liveAudio.isListening) {
      liveAudio.stopListening();
    } else {
      setActiveTab('overlay');
      void liveAudio.startListening('mic');
    }
  };

  if (overlaySettings.panicHidden && overlaySettings.cloakWorkspaceOnHide !== false) {
    return (
      <div
        id="cloaked-scratchpad-view"
        className="min-h-screen bg-[#090C10] text-slate-200 flex flex-col"
      >
        <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col px-6 py-8">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
            <span className="font-mono text-xs font-medium text-slate-400">Scratchpad</span>
            <button
              type="button"
              aria-label="Restore workspace"
              title={`Restore (${overlaySettings.toggleShortcut || DEFAULT_TOGGLE_SHORTCUT})`}
              onClick={() => updateOverlaySettings({ panicHidden: false })}
              className="rounded px-2 py-1 font-mono text-[11px] text-slate-500 hover:bg-slate-800/60 hover:text-slate-300"
            >
              Restore
            </button>
          </div>
          <textarea
            aria-label="Scratchpad notes"
            value={scratchpadNotes}
            onChange={(e) => setScratchpadNotes(e.target.value)}
            placeholder="Notes..."
            className="mt-4 flex-1 w-full resize-none bg-transparent font-mono text-sm leading-relaxed text-slate-300 placeholder:text-slate-600 focus:outline-none"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#090C10] text-[#F3F6FA] pb-20 md:pb-8">
      {/* Top Bar Contract: [Brand] — [4 Nav Links] — [1 Primary Action] */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#090C10]/90 backdrop-blur-md">
        <div className="mx-auto flex h-[54px] max-w-7xl items-center justify-between gap-8 px-4 sm:px-6">
          {/* Zone 1: Single-element Brand Wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('overlay')}
            className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            Kestrel
          </button>

          {/* Zone 2: 4 concise single-line text nav links */}
          <nav
            aria-label="Primary Workspace Navigation"
            className="hidden md:flex items-center gap-6 text-sm font-medium"
          >
            {(
              [
                { id: 'overlay', label: 'Live Overlay' },
                { id: 'chat', label: 'Coaching Chat' },
                { id: 'resume', label: 'Resume Context' },
                { id: 'vault', label: 'Offline Vault' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`relative py-1 whitespace-nowrap shrink-0 transition-colors ${
                  activeTab === tab.id
                    ? 'text-white after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[2px] after:bg-sky-400'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          {/* Zone 3: 1 Primary Action */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={togglePrimaryListening}
              className={`inline-flex min-h-[38px] items-center gap-2 rounded-lg px-4 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                liveAudio.isListening
                  ? 'bg-rose-500 text-white hover:bg-rose-400'
                  : 'bg-sky-500 text-slate-950 hover:bg-sky-400'
              }`}
            >
              {liveAudio.isListening ? (
                <>
                  <MicOff className="h-3.5 w-3.5" />
                  Stop Listening
                </>
              ) : (
                <>
                  <Mic className="h-3.5 w-3.5" />
                  Start Listening
                </>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="mx-auto max-w-7xl px-4 pt-5 sm:px-6">
        {/* Workspace Utility Strip (outside top bar per Top Bar Contract) */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/70 pb-3">
          <div className="flex min-w-0 items-center gap-2 text-xs text-slate-400">
            <span className="truncate font-medium text-slate-200">
              {resume ? `${resume.fullName} · ${resume.targetRole}` : 'No resume loaded'}
            </span>
            {engagementType === 'interview' && jobDescription && (
              <>
                <span aria-hidden="true" className="hidden md:inline">
                  ·
                </span>
                <span className="hidden md:inline truncate max-w-[260px] text-sky-300">
                  Target: {jobDescription.jobTitle}
                  {jobDescription.companyName ? ` @ ${jobDescription.companyName}` : ''}
                </span>
              </>
            )}
            <span aria-hidden="true" className="hidden sm:inline">
              ·
            </span>
            <span className="hidden sm:inline whitespace-nowrap">
              {!isOnline
                ? 'Offline Vault Active'
                : cloudCapabilities
                ? (() => {
                    const activeProviders = [
                      cloudCapabilities.hasGemini ? 'Gemini' : null,
                      cloudCapabilities.hasGroq ? 'Groq' : null,
                      cloudCapabilities.hasOpenAi ? 'OpenAI' : null,
                    ].filter(Boolean);
                    return activeProviders.length > 0
                      ? `${activeProviders.join(' → ')} + Vault Ready`
                      : 'Local Vault Ready';
                  })()
                : 'Live Cloud + Local Vault Ready'}
            </span>
            {liveAudio.isListening && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-sky-400 tabular-nums whitespace-nowrap">
                  {liveAudio.audioSource === 'tab' ? 'Tab' : 'Mic'}{' '}
                  {Math.round(liveAudio.inputLevel * 100)}%
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div
              role="group"
              aria-label="Engagement Type"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-[#11161E] p-1"
            >
              {(
                [
                  { id: 'interview', label: 'Job Interview' },
                  { id: 'consulting', label: 'Consulting Call' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleChangeEngagementType(item.id)}
                  className={`min-h-[30px] rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                    engagementType === item.id
                      ? 'bg-[#1A212D] text-sky-300 shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <PWAInstallButton toggleShortcut={overlaySettings.toggleShortcut || DEFAULT_TOGGLE_SHORTCUT} />
          </div>
        </div>

        {errorNotice && (
          <div
            role="alert"
            className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200"
          >
            <span>{errorNotice}</span>
            <div className="flex items-center gap-3 shrink-0">
              {activeQuestion && isOnline && (
                <button
                  type="button"
                  onClick={() => void requestAnswerForQuestion(activeQuestion)}
                  className="font-medium text-sky-300 hover:text-sky-200"
                >
                  Retry Live
                </button>
              )}
              <button
                type="button"
                onClick={() => setErrorNotice(null)}
                className="text-rose-300 hover:text-white"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {statusNotice && (
          <div
            role="status"
            className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-sky-500/30 bg-sky-950/20 px-4 py-2.5 text-xs text-sky-200"
          >
            <span>{statusNotice}</span>
            <button
              type="button"
              onClick={() => setStatusNotice(null)}
              className="text-sky-300 hover:text-white"
            >
              Dismiss
            </button>
          </div>
        )}

        {activeTab === 'overlay' && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Left 8 Columns: Controls + Stealth Teleprompter HUD + Manual/Quick Triggers */}
            <div className="space-y-4 lg:col-span-8">
              {/* Coaching Controls Bar */}
              <div className="flex flex-col gap-2.5 rounded-xl border border-slate-800 bg-[#11161E] p-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:p-3">
                {/* Segmented Coaching Mode Switch */}
                <div
                  role="group"
                  aria-label="Interview Coaching Mode"
                  className="grid grid-cols-4 items-center gap-1 rounded-lg bg-[#090C10] p-1 sm:flex"
                >
                  {(engagementType === 'consulting'
                    ? ([
                        { id: 'auto', label: 'Auto', fullLabel: 'Auto-Detect' },
                        { id: 'advisory', label: 'Advise', fullLabel: 'Advisory' },
                        { id: 'system_design', label: 'Arch', fullLabel: 'Architecture' },
                        { id: 'technical', label: 'Tech', fullLabel: 'Technical' },
                      ] as const)
                    : ([
                        { id: 'auto', label: 'Auto', fullLabel: 'Auto-Detect' },
                        { id: 'technical', label: 'Tech', fullLabel: 'Technical' },
                        { id: 'behavioral', label: 'STAR', fullLabel: 'Behavioral' },
                        { id: 'system_design', label: 'Design', fullLabel: 'System Design' },
                      ] as const)
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      aria-label={item.fullLabel}
                      onClick={() => setMode(item.id)}
                      className={`min-h-[36px] rounded-md px-2 py-1 text-center text-xs font-medium transition-colors whitespace-nowrap shrink-0 sm:px-3 ${
                        mode === item.id
                          ? 'bg-[#1A212D] text-white shadow-sm'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <span className="sm:hidden">{item.label}</span>
                      <span className="hidden sm:inline">{item.fullLabel}</span>
                    </button>
                  ))}
                </div>

                {/* Audio Source & Deep Thinking Controls */}
                <div className="grid grid-cols-3 gap-1.5 sm:flex sm:flex-wrap sm:items-center sm:gap-2">
                  <button
                    type="button"
                    aria-label="Capture Call Audio"
                    onClick={() => void liveAudio.startListening('tab')}
                    className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600 sm:px-3"
                    title="Capture caller audio directly from Zoom/Meet/Teams browser tab"
                  >
                    <MonitorSpeaker className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                    <span className="truncate sm:hidden">Call</span>
                    <span className="hidden sm:inline">Capture Call Audio</span>
                  </button>

                  <input
                    ref={audioFileInputRef}
                    type="file"
                    accept="audio/*"
                    onChange={handleAudioFileUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    aria-label="Upload Audio"
                    disabled={isTranscribingFile}
                    onClick={() => audioFileInputRef.current?.click()}
                    className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600 disabled:opacity-50 sm:px-3"
                  >
                    <FileAudio className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                    <span className="truncate sm:hidden">
                      {isTranscribingFile ? '...' : 'Audio'}
                    </span>
                    <span className="hidden sm:inline">
                      {isTranscribingFile ? 'Transcribing...' : 'Upload Audio'}
                    </span>
                  </button>

                  <button
                    type="button"
                    aria-label="High Thinking"
                    onClick={() =>
                      updateOverlaySettings({
                        deepThinkingDefault: !overlaySettings.deepThinkingDefault,
                      })
                    }
                    className={`inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors sm:px-3 ${
                      overlaySettings.deepThinkingDefault
                        ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                        : 'border-slate-700 bg-[#090C10] text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    <Sparkles className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate sm:hidden">Think</span>
                    <span className="hidden sm:inline">High Thinking</span>
                  </button>
                </div>
              </div>

              {/* Dominant Focal Anchor: Stealth Teleprompter HUD */}
              <StealthOverlayHud
                answer={currentAnswer}
                activeQuestion={activeQuestion}
                streamingText={streamingAnswerText}
                isGenerating={isGenerating}
                isListening={liveAudio.isListening}
                liveTranscriptPreview={interimText}
                settings={overlaySettings}
                engagementType={engagementType}
                onUpdateSettings={updateOverlaySettings}
                onEscalateDeepThinking={(q) => void requestAnswerForQuestion(q, true)}
                onRecordingShortcutChange={setIsRecordingShortcut}
              />

              {/* Direct Question Prompt / Live Simulation Bar */}
              <div className="rounded-xl border border-slate-800 bg-[#11161E] p-4 space-y-3">
                <form onSubmit={handleManualSubmit} className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    value={manualQuestion}
                    onChange={(e) => setManualQuestion(e.target.value)}
                    placeholder={
                      engagementType === 'consulting'
                        ? 'Type or paste a client or analyst question for instant advisory guidance...'
                        : 'Type or paste an interviewer question for instant teleprompter output...'
                    }
                    aria-label="Interviewer question input"
                    className="flex-1 min-h-[44px] rounded-lg border border-slate-800 bg-[#090C10] px-3.5 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={isGenerating}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-sky-500 px-5 py-2 text-sm font-semibold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Send className="h-4 w-4" />
                    <span>{isGenerating ? 'Generating...' : 'Get Live Answer'}</span>
                  </button>
                </form>

                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-slate-400">
                    {engagementType === 'consulting' ? 'Consulting scenarios:' : 'Practice triggers:'}
                  </span>
                  {quickPrompts.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => {
                        setMode(item.mode);
                        setTranscript((prev) => [
                          ...prev,
                          {
                            id: `tr-${Date.now()}`,
                            timestamp: Date.now(),
                            speaker: 'interviewer',
                            text: item.question,
                            isFinal: true,
                          },
                        ]);
                        void requestAnswerForQuestion(item.question);
                      }}
                      className="min-h-[34px] rounded-lg border border-slate-800 bg-[#090C10] px-3 py-1 text-xs text-slate-300 transition-colors hover:border-slate-700 hover:text-white"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Right 4 Columns: Live Transcript Stream + Local Session Save + Resume Grounding */}
            <aside className="space-y-4 lg:col-span-4">
              {/* Live Transcript & Auto-Detection Panel */}
              <section className="rounded-xl border border-slate-800 bg-[#11161E] p-4">
                <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
                  <div>
                    <h2 className="font-display text-sm font-semibold text-white">
                      Live Transcript Stream
                    </h2>
                    <p className="text-[11px] text-slate-400">
                      Auto-question detection:{' '}
                      <button
                        type="button"
                        onClick={() =>
                          updateOverlaySettings({
                            autoDetectQuestions: !overlaySettings.autoDetectQuestions,
                          })
                        }
                        className="font-medium text-sky-400 hover:underline"
                      >
                        {overlaySettings.autoDetectQuestions ? 'Enabled' : 'Paused'}
                      </button>
                    </p>
                  </div>
                  <Headphones className="h-4 w-4 text-slate-400" />
                </div>

                <div
                  ref={transcriptContainerRef}
                  data-testid="live-transcript-stream"
                  className="mt-3 max-h-64 space-y-2.5 overflow-y-auto pr-1"
                >
                  {transcript.length === 0 && !interimText && (
                    <p className="py-6 text-center text-xs text-slate-500">
                      Start Listening (mic or call tab audio) or run a practice question to see
                      real-time transcription here.
                    </p>
                  )}

                  {transcript.map((item) => (
                    <div
                      key={item.id}
                      className="rounded-lg border border-slate-800/80 bg-[#090C10] p-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between text-[11px] text-slate-500">
                        <span className="font-medium text-sky-400">
                          {item.speaker === 'interviewer'
                            ? engagementType === 'consulting'
                              ? 'Client / Analyst'
                              : 'Interviewer'
                            : 'You'}
                        </span>
                        <span className="font-mono tabular-nums">
                          {new Date(item.timestamp).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                          })}
                        </span>
                      </div>
                      <p className="mt-1 leading-relaxed text-slate-200">{item.text}</p>
                    </div>
                  ))}

                  {interimText && (
                    <div className="rounded-lg border border-dashed border-sky-500/40 bg-[#090C10] p-2.5 text-xs text-slate-300">
                      <span className="text-[11px] font-medium text-sky-400">Listening...</span>
                      <p className="mt-1">{interimText}</p>
                    </div>
                  )}
                </div>

                {/* Save Session Locally */}
                <div className="mt-4 space-y-2 border-t border-slate-800 pt-3">
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={sessionTitle}
                      onChange={(e) => setSessionTitle(e.target.value)}
                      placeholder="Session title"
                      aria-label="Session title"
                      className="min-h-[38px] rounded-lg border border-slate-800 bg-[#090C10] px-2.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={sessionCompany}
                      onChange={(e) => setSessionCompany(e.target.value)}
                      placeholder="Company"
                      aria-label="Company name"
                      className="min-h-[38px] rounded-lg border border-slate-800 bg-[#090C10] px-2.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleSaveCurrentSession}
                    className="inline-flex w-full min-h-[40px] items-center justify-center gap-2 rounded-lg border border-slate-700 bg-[#090C10] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-[#1A212D]"
                  >
                    <BookmarkCheck className="h-3.5 w-3.5 text-sky-400" />
                    Save Session to Local Vault
                  </button>
                </div>
              </section>

              {/* Resume & Call Brief Grounding Card */}
              <section className="rounded-xl border border-slate-800 bg-[#11161E] p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-display text-sm font-semibold text-white">
                    {engagementType === 'consulting'
                      ? 'Active Consulting Context'
                      : 'Active Resume Grounding'}
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveTab('resume')}
                    className="text-xs font-medium text-sky-400 hover:underline"
                  >
                    {engagementType === 'consulting'
                      ? consultingBrief
                        ? 'Edit Brief'
                        : 'Add Call Brief'
                      : resume
                      ? 'Edit Resume'
                      : 'Upload Resume'}
                  </button>
                </div>

                {engagementType === 'interview' && (
                  <div className="rounded-lg border border-slate-800 bg-[#090C10] p-2.5 text-xs space-y-1">
                    {jobDescription ? (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <p className="font-medium text-sky-300 truncate">
                            {jobDescription.jobTitle}
                            {jobDescription.companyName ? ` @ ${jobDescription.companyName}` : ''}
                          </p>
                          {resume && jobDescription.mustHaveSkills.length > 0 && (
                            <span className="font-mono text-[10px] text-emerald-300 shrink-0 tabular-nums">
                              {computeResumeJobOverlap(resume, jobDescription).overlapPercent}% fit
                            </span>
                          )}
                        </div>
                        {jobDescription.mustHaveSkills.length > 0 && (
                          <p className="text-[11px] text-slate-300 line-clamp-2">
                            Stack: {jobDescription.mustHaveSkills.slice(0, 6).join(' · ')}
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="text-[11px] text-slate-400">
                        No Target Job Description loaded. Upload or paste a JD in Resume Context to
                        tailor interview answers to a specific role.
                      </p>
                    )}
                  </div>
                )}

                {engagementType === 'consulting' && (
                  <div className="rounded-lg border border-slate-800 bg-[#090C10] p-2.5 text-xs space-y-1">
                    {consultingBrief ? (
                      <>
                        <p className="font-medium text-sky-300">
                          {consultingBrief.clientTopic || 'Consulting Engagement'}
                        </p>
                        {consultingBrief.targetCompanies && (
                          <p className="text-[11px] text-slate-300">
                            Scope: {consultingBrief.targetCompanies}
                          </p>
                        )}
                        {(consultingBrief.hourlyRate || consultingBrief.recommendedRateRange) && (
                          <p className="text-[11px] text-slate-400">
                            Rate: {consultingBrief.hourlyRate || consultingBrief.recommendedRateRange}
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="text-[11px] text-slate-400">
                        No Call Brief saved yet. Add target companies & hourly rate in Resume
                        Context to tailor advisory guidance.
                      </p>
                    )}
                  </div>
                )}

                {resume ? (
                  <div className="space-y-2 text-xs">
                    <p className="font-medium text-slate-200">
                      {resume.fullName} · {resume.targetRole}
                    </p>
                    <p className="line-clamp-3 leading-relaxed text-slate-400">{resume.summary}</p>
                    {resume.coreSkills.length > 0 && (
                      <p className="text-[11px] text-slate-400">
                        Skills: {resume.coreSkills.slice(0, 6).join(' · ')}
                      </p>
                    )}
                    {(resume.projects.length > 0 || resume.githubUrl || resume.portfolioUrl) && (
                      <p className="text-[11px] text-sky-400/90">
                        {[
                          resume.projects.length > 0
                            ? `${resume.projects.length} projects indexed`
                            : '',
                          resume.githubUrl ? 'GitHub linked' : '',
                          resume.portfolioUrl ? 'Portfolio linked' : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-xs leading-relaxed text-slate-400">
                    Upload or paste your resume so generated answers cite your actual projects,
                    architecture ownership, and metrics.
                  </p>
                )}
              </section>
            </aside>
          </div>
        )}

        {activeTab === 'chat' && (
          <CoachingChatPanel
            messages={chatMessages}
            onUpdateMessages={handleUpdateChat}
            resume={resume}
            jobDescription={jobDescription}
            consultingBrief={consultingBrief}
            engagementType={engagementType}
            isOnline={isOnline}
          />
        )}

        {activeTab === 'resume' && (
          <div className="rounded-xl border border-slate-800 bg-[#11161E] p-4 sm:p-6">
            <ResumePanel
              profile={resume}
              onSaveProfile={handleSaveResume}
              jobDescription={jobDescription}
              onSaveJobDescription={handleSaveJobDescription}
              consultingBrief={consultingBrief}
              onSaveConsultingBrief={handleSaveConsultingBrief}
              engagementType={engagementType}
              onChangeEngagementType={handleChangeEngagementType}
              isOnline={isOnline}
            />
          </div>
        )}

        {activeTab === 'vault' && (
          <OfflineVaultPanel
            sessions={sessions}
            onDeleteSession={handleDeleteSession}
            onPracticeQuestion={handlePracticeFromVault}
          />
        )}
      </main>

      {/* Mobile Bottom Thumb-Zone Navigation (44px+ hitboxes, <=15% sticky height cap) */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed bottom-0 left-0 right-0 z-30 grid h-[60px] grid-cols-4 items-center border-t border-slate-800 bg-[#090C10]/95 backdrop-blur-md pb-safe md:hidden"
      >
        {(
          [
            { id: 'overlay', label: 'Overlay', icon: AudioLines },
            { id: 'chat', label: 'Coach', icon: MessageSquare },
            { id: 'resume', label: 'Resume', icon: FileUser },
            { id: 'vault', label: 'Vault', icon: Database },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`flex min-h-[44px] flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors ${
                active ? 'text-sky-400' : 'text-slate-400'
              }`}
            >
              <Icon className="h-5 w-5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <OfflineIndicator />
    </div>
  );
}
