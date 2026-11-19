import React, { useMemo, useState } from 'react';
import { Download, Play, Search, Trash2 } from 'lucide-react';
import type { SavedSession } from '../types';
import { exportSessionToMarkdown, filterSessions } from '../utils/offlineVault';

interface OfflineVaultPanelProps {
  sessions: SavedSession[];
  onDeleteSession: (id: string) => void;
  onPracticeQuestion: (question: string) => void;
}

export const OfflineVaultPanel: React.FC<OfflineVaultPanelProps> = ({
  sessions,
  onDeleteSession,
  onPracticeQuestion,
}) => {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string>(sessions[0]?.id || '');

  const filtered = useMemo(() => filterSessions(sessions, search), [sessions, search]);
  const activeSession =
    filtered.find((s) => s.id === selectedId) || filtered[0] || null;

  const handleDownloadMarkdown = (session: SavedSession) => {
    const md = exportSessionToMarkdown(session);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(session.title || 'interview-session')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')}.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-white">
            Local Offline Transcript Vault
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Zero cloud sync. Transcripts and Q&A records stay encrypted in browser IndexedDB for
            privacy and offline practice.
          </p>
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company, question, transcript..."
            aria-label="Search saved sessions"
            className="w-full min-h-[42px] rounded-lg border border-slate-800 bg-[#090C10] pl-9 pr-3 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-[#11161E] p-10 text-center">
          <p className="text-sm font-medium text-slate-200">
            {sessions.length === 0
              ? 'No saved interview sessions yet'
              : 'No sessions match your search'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Run a live session or click "Save Session to Vault" in the Live Overlay view.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Session List */}
          <div className="space-y-2 lg:col-span-4">
            {filtered.map((session) => {
              const isSelected = activeSession?.id === session.id;
              return (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => setSelectedId(session.id)}
                  className={`w-full rounded-xl border p-3.5 text-left transition-colors ${
                    isSelected
                      ? 'border-sky-500/50 bg-[#1A212D]'
                      : 'border-slate-800 bg-[#11161E] hover:border-slate-700'
                  }`}
                >
                  <p className="truncate text-sm font-semibold text-white">{session.title}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-400">
                    <span>{session.company || 'Personal'}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{session.answers.length} answers</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {new Date(session.updatedAt).toLocaleDateString()}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Active Session Detail */}
          {activeSession && (
            <div className="space-y-4 rounded-xl border border-slate-800 bg-[#11161E] p-4 sm:p-5 lg:col-span-8">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
                <div>
                  <h3 className="font-display text-base font-semibold text-white">
                    {activeSession.title}
                  </h3>
                  <p className="mt-1 text-xs text-slate-400">
                    {activeSession.company} · {activeSession.role} ·{' '}
                    {new Date(activeSession.createdAt).toLocaleString()}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleDownloadMarkdown(activeSession)}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
                  >
                    <Download className="h-3.5 w-3.5 text-sky-400" />
                    Export MD
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteSession(activeSession.id)}
                    aria-label={`Delete session ${activeSession.title}`}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-800 px-3 py-1.5 text-xs font-medium text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete
                  </button>
                </div>
              </div>

              <div className="space-y-4">
                <p className="text-xs font-medium text-slate-400">
                  Saved Q&A Cards ({activeSession.answers.length})
                </p>
                {activeSession.answers.map((ans) => (
                  <div
                    key={ans.id}
                    className="space-y-2 rounded-lg border border-slate-800 bg-[#090C10] p-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="text-sm font-medium text-white">{ans.question}</p>
                      <button
                        type="button"
                        onClick={() => onPracticeQuestion(ans.question)}
                        className="inline-flex min-h-[34px] items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-xs font-medium text-sky-300 hover:border-sky-500/40"
                      >
                        <Play className="h-3 w-3" />
                        Practice Now
                      </button>
                    </div>
                    <p className="text-xs leading-relaxed text-slate-300">{ans.spokenAnswer}</p>
                  </div>
                ))}
              </div>

              {activeSession.transcript.length > 0 && (
                <div className="space-y-2 border-t border-slate-800 pt-4">
                  <p className="text-xs font-medium text-slate-400">
                    Transcript Log ({activeSession.transcript.length} turns)
                  </p>
                  <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-slate-800 bg-[#090C10] p-3 text-xs">
                    {activeSession.transcript.map((item) => (
                      <div key={item.id} className="leading-relaxed text-slate-300">
                        <span className="font-mono text-[11px] text-slate-500">
                          [{new Date(item.timestamp).toLocaleTimeString()}]
                        </span>{' '}
                        <span className="font-medium text-sky-300">
                          {item.speaker === 'interviewer' ? 'Interviewer' : 'Candidate'}:
                        </span>{' '}
                        {item.text}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
