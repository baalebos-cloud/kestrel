import React from 'react';
import type { ValueStore } from '../utils/frameBatchedStore';
import { useStoreValue } from '../hooks/useStoreValue';

/**
 * High-frequency live indicators. Each subscribes to its own store so interim
 * transcripts and mic levels update without re-rendering the App tree.
 */

export const InterimTranscriptBubble = React.memo(function InterimTranscriptBubble({
  store,
}: {
  store: ValueStore<string>;
}) {
  const interimText = useStoreValue(store);
  if (!interimText) return null;
  return (
    <div className="rounded-lg border border-dashed border-sky-500/40 bg-[#090C10] p-2.5 text-xs text-slate-300">
      <span className="text-[11px] font-medium text-sky-400">Listening...</span>
      <p className="mt-1">{interimText}</p>
    </div>
  );
});

export const TranscriptEmptyState = React.memo(function TranscriptEmptyState({
  store,
  hasTranscript,
}: {
  store: ValueStore<string>;
  hasTranscript: boolean;
}) {
  const interimText = useStoreValue(store);
  if (hasTranscript || interimText) return null;
  return (
    <p className="py-6 text-center text-xs text-slate-500">
      Start Listening (mic or call tab audio) or run a practice question to see real-time
      transcription here.
    </p>
  );
});

export const InputLevelReadout = React.memo(function InputLevelReadout({
  store,
}: {
  store: ValueStore<number>;
}) {
  const level = useStoreValue(store);
  return <>{Math.round(level * 100)}%</>;
});
