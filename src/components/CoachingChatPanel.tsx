import React, { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, RotateCcw, Send, Sparkles, Trash2 } from 'lucide-react';
import type {
  ChatMessage,
  ConsultingBrief,
  EngagementType,
  JobDescriptionProfile,
  PersonalDatasetEntry,
  ResumeProfile,
} from '../types';
import { getAuthHeaders } from '../firebase';
import { useLiveVoiceCoach } from '../hooks/useAudioPipeline';

interface CoachingChatPanelProps {
  messages: ChatMessage[];
  onUpdateMessages: (next: ChatMessage[]) => void;
  resume: ResumeProfile | null;
  jobDescription: JobDescriptionProfile | null;
  consultingBrief: ConsultingBrief | null;
  datasetEntries?: PersonalDatasetEntry[];
  engagementType: EngagementType;
  isOnline: boolean;
}

function sanitizeChatError(raw: string): string {
  const msg = raw.trim();
  if (!msg) return 'Unable to reach live AI providers right now. Please click Retry.';
  if (msg.includes('503') || msg.includes('UNAVAILABLE') || msg.includes('high demand')) {
    return 'Cloud AI providers are experiencing brief high demand right now. Click Retry in a second.';
  }
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
    return 'Rate limit reached across active cloud providers. Wait a moment and click Retry.';
  }
  const jsonMatch = msg.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        return parsed.error.message;
      }
    } catch {
      // Ignore parse failure
    }
  }
  return msg;
}

export const CoachingChatPanel: React.FC<CoachingChatPanelProps> = ({
  messages,
  onUpdateMessages,
  resume,
  jobDescription,
  consultingBrief,
  datasetEntries = [],
  engagementType,
  isOnline,
}) => {
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [deepThinking, setDeepThinking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedPrompt, setFailedPrompt] = useState<{
    historySnapshot: ChatMessage[];
    message: string;
  } | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const voiceCoach = useLiveVoiceCoach({
    onInputTranscript: (text) => {
      const entry: ChatMessage = {
        id: `voice-u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'user',
        text,
        timestamp: Date.now(),
        modelUsed: 'gemini-3.8-live',
      };
      onUpdateMessages([...messagesRef.current, entry]);
    },
    onOutputTranscript: (text) => {
      const entry: ChatMessage = {
        id: `voice-a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'assistant',
        text,
        timestamp: Date.now(),
        modelUsed: 'gemini-3.8-live',
      };
      onUpdateMessages([...messagesRef.current, entry]);
    },
    onError: (msg) => setError(msg),
  });

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const sendMessageToCoach = async (
    trimmed: string,
    nextHistory: ChatMessage[],
    priorHistory: ChatMessage[]
  ) => {
    setError(null);
    setFailedPrompt(null);

    if (!isOnline) {
      const offlineMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        text: 'You are currently offline. Switch to the Live Overlay or Offline Vault tab to practice locally against your saved transcripts and resume.',
        timestamp: Date.now(),
        modelUsed: 'Offline Notice',
      };
      onUpdateMessages([...nextHistory, offlineMsg]);
      return;
    }

    setIsSending(true);
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), deepThinking ? 26000 : 18000);
      const res = await fetch('/api/interview/chat', {
        method: 'POST',
        headers: await getAuthHeaders({ 'Content-Type': 'application/json' }),
        signal: controller.signal,
        body: JSON.stringify({
          history: priorHistory.map((m) => ({ role: m.role, text: m.text })),
          message: trimmed,
          resume,
          jobDescription,
          engagementType,
          consultingBrief,
          datasetEntries,
          deepThinking,
        }),
      });
      clearTimeout(timeoutId);
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Chat request failed.');
      }

      const aiMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        text: data.reply || 'No response received.',
        timestamp: Date.now(),
        modelUsed: data.modelUsed,
        deepThinking: data.deepThinking,
      };
      onUpdateMessages([...nextHistory, aiMsg]);
    } catch (err) {
      const rawMsg =
        err instanceof Error && err.name === 'AbortError'
          ? 'Request timed out during a traffic spike. Click Retry.'
          : err instanceof Error
          ? err.message
          : 'Unable to get coaching response.';
      setError(sanitizeChatError(rawMsg));
      setFailedPrompt({ historySnapshot: nextHistory, message: trimmed });
    } finally {
      setIsSending(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isSending) return;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: trimmed,
      timestamp: Date.now(),
    };
    const nextHistory = [...messages, userMsg];
    onUpdateMessages(nextHistory);
    setInput('');
    await sendMessageToCoach(trimmed, nextHistory, messages);
  };

  const handleRetryLast = async () => {
    if (!failedPrompt || isSending) return;
    const prior = failedPrompt.historySnapshot.slice(0, -1);
    await sendMessageToCoach(failedPrompt.message, failedPrompt.historySnapshot, prior);
  };

  return (
    <div className="flex h-[calc(100dvh-220px)] min-h-[460px] flex-col rounded-xl border border-slate-800 bg-[#11161E]">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
        <div>
          <h2 className="font-display text-base font-semibold text-white">
            {engagementType === 'consulting'
              ? 'Consulting Strategy Coach & Call Prep'
              : 'Multi-Turn Interview Coach & Voice Practice'}
          </h2>
          <p className="text-xs text-slate-400">
            {engagementType === 'consulting'
              ? 'Calibrate hourly rates, draft client replies, or stress-test market & architecture viewpoints.'
              : 'Rehearse follow-ups, refine STAR stories, or start a live voice mock session.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setDeepThinking((v) => !v)}
            className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              deepThinking
                ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                : 'border-slate-700 bg-[#090C10] text-slate-300 hover:border-slate-600'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            High Thinking {deepThinking ? 'On' : 'Off'}
          </button>

          <button
            type="button"
            onClick={() => (voiceCoach.isActive ? voiceCoach.stop() : voiceCoach.start())}
            disabled={voiceCoach.isConnecting}
            className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
              voiceCoach.isActive
                ? 'bg-rose-500 text-white hover:bg-rose-400'
                : 'border border-slate-700 bg-[#090C10] text-slate-200 hover:border-slate-600'
            }`}
          >
            {voiceCoach.isActive ? (
              <>
                <MicOff className="h-3.5 w-3.5" />
                End Live Voice
              </>
            ) : (
              <>
                <Mic className="h-3.5 w-3.5 text-sky-400" />
                {voiceCoach.isConnecting ? 'Connecting...' : 'Live Voice Mock'}
              </>
            )}
          </button>

          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => onUpdateMessages([])}
              aria-label="Clear coaching chat history"
              className="inline-flex min-h-[38px] items-center gap-1 rounded-lg border border-slate-800 px-2.5 py-1.5 text-xs text-slate-400 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-500/40 bg-rose-950/30 px-4 py-2 text-xs text-rose-200"
        >
          <span>{error}</span>
          <div className="flex items-center gap-2 shrink-0">
            {failedPrompt && (
              <button
                type="button"
                onClick={() => void handleRetryLast()}
                disabled={isSending}
                className="inline-flex min-h-[30px] items-center gap-1 rounded border border-rose-400/40 bg-rose-500/20 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-500/30 disabled:opacity-50 whitespace-nowrap"
              >
                <RotateCcw className="h-3 w-3" />
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setError(null);
                setFailedPrompt(null);
              }}
              className="text-rose-300 hover:text-white whitespace-nowrap"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Thread */}
      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {messages.length === 0 && (
          <div className="mx-auto max-w-lg py-10 text-center">
            <p className="text-sm font-medium text-slate-200">
              {engagementType === 'consulting'
                ? 'Prepare advisory talking points, rate positioning, and vendor comparisons'
                : 'Ask for deeper code walkthroughs, architecture trade-offs, or STAR polishing'}
            </p>
            <p className="mt-1 text-xs text-slate-400">
              {engagementType === 'consulting'
                ? 'Grounded in your profile, imported links, and active Consulting Call Brief.'
                : jobDescription
                ? `Grounded in your resume and tailored to ${jobDescription.jobTitle}${
                    jobDescription.companyName ? ` @ ${jobDescription.companyName}` : ''
                  }.`
                : 'Your conversation history stays persisted locally and uses your uploaded resume.'}
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              {(engagementType === 'consulting'
                ? [
                    `Compare ${
                      consultingBrief?.targetCompanies || 'Prime Intellect, Applied Compute, and Tinker'
                    } strictly from public capabilities & trade-offs`,
                    'Review my hourly consulting rate and expert-network reply strategy',
                    'What deep technical follow-ups should I anticipate on inference latency & GPU economics?',
                  ]
                : jobDescription
                ? [
                    `Tailor my top projects to ${jobDescription.jobTitle}${
                      jobDescription.companyName ? ` at ${jobDescription.companyName}` : ''
                    }`,
                    'Ask me 3 sharp technical questions targeting the gaps in this job description',
                    'Refine my 60-second STAR story to align with these role expectations',
                  ]
                : [
                    'Drill me on system design bottlenecks for my top project',
                    'Rewrite my conflict story in crisp 60-second STAR format',
                    'Give me 3 likely follow-ups to designing a distributed cache',
                  ]
              ).map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => setInput(prompt)}
                  className="rounded-lg border border-slate-800 bg-[#090C10] px-3 py-2 text-left text-xs text-slate-300 hover:border-slate-700 hover:text-white"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            <div
              className={`max-w-[85%] rounded-xl px-4 py-3 text-sm leading-relaxed ${
                msg.role === 'user'
                  ? 'bg-sky-500/15 border border-sky-500/30 text-slate-100'
                  : 'bg-[#090C10] border border-slate-800 text-slate-200'
              }`}
            >
              <div className="mb-1 flex items-center gap-2 text-[11px] text-slate-400">
                <span className="font-medium text-slate-300">
                  {msg.role === 'user' ? 'You' : 'Kestrel Coach'}
                </span>
                {msg.modelUsed && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">{msg.modelUsed}</span>
                  </>
                )}
                {msg.deepThinking && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-sky-400">High Thinking</span>
                  </>
                )}
              </div>
              <div className="whitespace-pre-wrap">{msg.text}</div>
            </div>
          </div>
        ))}
        <div ref={scrollEndRef} />
      </div>

      {/* Input */}
      <form onSubmit={handleSend} className="flex items-center gap-2 border-t border-slate-800 p-3">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask a follow-up, paste a coding constraint, or refine your answer..."
          aria-label="Coaching chat message"
          className="flex-1 min-h-[44px] rounded-lg border border-slate-800 bg-[#090C10] px-3.5 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
        />
        <button
          type="submit"
          disabled={isSending || !input.trim()}
          aria-label="Send message"
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-semibold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-50"
        >
          <Send className="h-4 w-4" />
          <span className="hidden sm:inline">{isSending ? 'Thinking...' : 'Send'}</span>
        </button>
      </form>
    </div>
  );
};
