import React, { useCallback, useEffect, useState } from 'react';
import {
  Copy,
  Check,
  Database,
  Eye,
  EyeOff,
  ExternalLink,
  Keyboard,
  Maximize2,
  Minimize2,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type { CoachingAnswer, EngagementType, OverlaySettings } from '../types';
import {
  DEFAULT_TOGGLE_SHORTCUT,
  formatShortcutFromEvent,
} from '../utils/shortcutMatcher';
import { ArchitectureDiagramView } from './ArchitectureDiagramView';
import type { ValueStore } from '../utils/frameBatchedStore';
import { useStoreValue } from '../hooks/useStoreValue';

/*
 * Leaf components that subscribe to the high-frequency stores. Only these
 * re-render per streamed token / interim transcript, not the whole HUD.
 */
const StreamingStatusLabel = React.memo(function StreamingStatusLabel({
  store,
}: {
  store: ValueStore<string>;
}) {
  const text = useStoreValue(store);
  return <>{text.trim() ? 'Streaming live' : 'Drafting opener...'}</>;
});

const StreamingAnswerBody = React.memo(function StreamingAnswerBody({
  store,
  engagementType,
  fontSize,
}: {
  store: ValueStore<string>;
  engagementType: EngagementType;
  fontSize: number;
}) {
  const liveText = useStoreValue(store);
  const heading = engagementType === 'consulting' ? 'Advisory Guidance' : 'Professional Answer';
  if (!liveText.trim()) {
    return (
      <div className="space-y-2.5 pt-1" aria-live="polite">
        <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">{heading}</p>
        <div className="h-4 w-2/3 animate-pulse rounded bg-slate-800" />
        <div className="h-4 w-full animate-pulse rounded bg-slate-800" />
        <div className="h-4 w-5/6 animate-pulse rounded bg-slate-800" />
      </div>
    );
  }
  return (
    <div className="space-y-2 pt-1" aria-live="polite">
      <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">{heading}</p>
      <div
        style={{ fontSize: `${fontSize}px` }}
        className="leading-relaxed text-[#F8FAFC] max-w-[72ch]"
      >
        {liveText}
        <span className="ml-1 inline-block h-4 w-1.5 align-middle bg-sky-400 animate-pulse" />
      </div>
      <p className="text-[11px] text-slate-400">Loading key anchor cues and supporting details...</p>
    </div>
  );
});

const HearingPreview = React.memo(function HearingPreview({
  store,
  fallback,
}: {
  store: ValueStore<string>;
  fallback: string;
}) {
  const preview = useStoreValue(store).trim();
  return <>{preview ? `Hearing: "${preview}"` : fallback}</>;
});

interface StealthOverlayHudProps {
  answer: CoachingAnswer | null;
  activeQuestion?: string | null;
  /** Streamed answer text; subscribed to by leaf components only. */
  streamingTextStore: ValueStore<string>;
  isGenerating: boolean;
  isListening?: boolean;
  /** Interim (not yet final) transcript text. */
  interimTextStore: ValueStore<string>;
  settings: OverlaySettings;
  engagementType?: EngagementType;
  onUpdateSettings: (patch: Partial<OverlaySettings>) => void;
  onEscalateDeepThinking: (question: string) => void;
  onRegroundWithDataset?: (question: string) => void;
  onRecordingShortcutChange?: (recording: boolean) => void;
}

const StealthOverlayHudInner: React.FC<StealthOverlayHudProps> = ({
  answer,
  activeQuestion = null,
  streamingTextStore,
  isGenerating,
  isListening = false,
  interimTextStore,
  settings,
  engagementType = 'interview',
  onUpdateSettings,
  onEscalateDeepThinking,
  onRegroundWithDataset,
  onRecordingShortcutChange,
}) => {
  const [copiedCode, setCopiedCode] = useState(false);
  const [showAppearance, setShowAppearance] = useState(false);
  const [isRecordingShortcut, setIsRecordingShortcut] = useState(false);
  const [shortcutNotice, setShortcutNotice] = useState<string | null>(null);
  const [pipActive, setPipActive] = useState(false);
  const [pipNotice, setPipNotice] = useState<string | null>(null);

  const activeShortcut = settings.toggleShortcut || DEFAULT_TOGGLE_SHORTCUT;

  const setRecordingMode = useCallback(
    (recording: boolean) => {
      setIsRecordingShortcut(recording);
      onRecordingShortcutChange?.(recording);
    },
    [onRecordingShortcutChange]
  );

  const handleCopyCode = useCallback(async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // Clipboard fallback
    }
  }, []);

  // Capture user's custom Hide / Unhide key combination when Record Shortcut is active
  useEffect(() => {
    if (!isRecordingShortcut) return;
    const onRecordKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        setRecordingMode(false);
        setShortcutNotice(null);
        return;
      }

      const formatted = formatShortcutFromEvent(e);
      if (!formatted) {
        setShortcutNotice('Include Ctrl, Alt, Shift, Cmd, or a function key (F1–F12).');
        return;
      }

      onUpdateSettings({ toggleShortcut: formatted });
      setRecordingMode(false);
      setShortcutNotice(`Shortcut updated to ${formatted}`);
    };

    window.addEventListener('keydown', onRecordKeyDown, true);
    return () => window.removeEventListener('keydown', onRecordKeyDown, true);
  }, [isRecordingShortcut, onUpdateSettings, setRecordingMode]);

  const openDocumentPiP = useCallback(async () => {
    setPipNotice(null);
    const docPip = (
      window as unknown as {
        documentPictureInPicture?: {
          requestWindow: (opts?: { width?: number; height?: number }) => Promise<Window>;
        };
      }
    ).documentPictureInPicture;

    if (!docPip) {
      setPipNotice(
        'Floating PiP requires Chrome/Edge desktop. On mobile or Safari, use Standalone PWA mode on your phone.'
      );
      return;
    }

    try {
      const pipWin = await docPip.requestWindow({ width: 420, height: 340 });
      pipWin.document.body.style.margin = '0';
      pipWin.document.body.style.background = '#090C10';
      pipWin.document.body.style.color = '#F3F6FA';
      pipWin.document.body.style.fontFamily = 'system-ui, -apple-system, sans-serif';
      pipWin.document.body.style.padding = '16px';

      const renderIntoPip = () => {
        const container = pipWin.document.getElementById('pip-root');
        if (!container) return;
        const heading = answer?.question || 'Waiting for next interviewer question...';
        const script =
          answer?.spokenAnswer ||
          'Start listening in the main tab. New answers will mirror here automatically.';
        const bullets = (answer?.keyBullets || [])
          .map((b) => `<li style="margin:4px 0;color:#CBD5E1;">${b}</li>`)
          .join('');
        container.innerHTML = `
          <div style="font-size:11px;color:#38BDF8;margin-bottom:6px;letter-spacing:0.02em;">
            KESTREL STEALTH TELEPROMPTER
          </div>
          <div style="font-size:13px;font-weight:600;color:#94A3B8;margin-bottom:10px;">
            ${heading.replace(/</g, '&lt;')}
          </div>
          <div style="font-size:${settings.fontSize}px;line-height:1.55;color:#F8FAFC;margin-bottom:12px;">
            ${script.replace(/</g, '&lt;')}
          </div>
          ${bullets ? `<ul style="padding-left:18px;font-size:12px;margin:0;">${bullets}</ul>` : ''}
        `;
      };

      const rootDiv = pipWin.document.createElement('div');
      rootDiv.id = 'pip-root';
      pipWin.document.body.appendChild(rootDiv);
      renderIntoPip();
      setPipActive(true);

      pipWin.addEventListener('pagehide', () => {
        setPipActive(false);
      });
    } catch {
      setPipNotice('Unable to open floating PiP window in this browser frame.');
    }
  }, [answer, settings.fontSize]);

  if (settings.panicHidden) {
    return (
      <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-[#11161E] px-4 py-3">
        <span className="text-xs text-slate-400">
          Teleprompter concealed ({activeShortcut} to restore)
        </span>
        <button
          type="button"
          onClick={() => onUpdateSettings({ panicHidden: false })}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-700 bg-[#1A212D] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
        >
          <Eye className="h-3.5 w-3.5 text-sky-400" />
          Restore Overlay
        </button>
      </div>
    );
  }

  return (
    <section
      aria-label="Live Teleprompter Overlay"
      style={{ opacity: settings.stealthOverlayActive ? settings.opacity : 1 }}
      className={`rounded-xl border transition-all duration-200 ${
        settings.stealthOverlayActive
          ? 'border-sky-500/30 bg-[#0B0F15]/90 backdrop-blur-xl shadow-2xl'
          : 'border-slate-800 bg-[#11161E]'
      }`}
    >
      {/* Minimal Overlay Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400">
          <span className="font-medium text-slate-200 whitespace-nowrap">Teleprompter HUD</span>
          {answer && !isGenerating && (
            <>
              <span aria-hidden="true">·</span>
              <span className="capitalize whitespace-nowrap">
                {answer.category.replace('_', ' ')}
              </span>
              <span aria-hidden="true" className="hidden sm:inline">
                ·
              </span>
              <span
                className={`hidden sm:inline font-mono text-[11px] whitespace-nowrap ${
                  answer.source === 'offline' ? 'text-amber-300' : ''
                }`}
              >
                {answer.source === 'offline' ? `${answer.modelUsed} (Offline Fallback)` : answer.modelUsed}
              </span>
              {typeof answer.firstTokenMs === 'number' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className="font-mono text-[11px] text-sky-400 tabular-nums whitespace-nowrap"
                    title={
                      typeof answer.totalMs === 'number'
                        ? `First words in ${(answer.firstTokenMs / 1000).toFixed(1)}s · Full answer in ${(answer.totalMs / 1000).toFixed(1)}s`
                        : undefined
                    }
                  >
                    {(answer.firstTokenMs / 1000).toFixed(1)}s first word
                  </span>
                </>
              )}
            </>
          )}
          {isGenerating && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-sky-400 whitespace-nowrap">
                <StreamingStatusLabel store={streamingTextStore} />
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowAppearance((v) => !v)}
            aria-expanded={showAppearance}
            aria-label="Overlay display settings"
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Display</span>
          </button>

          <button
            type="button"
            onClick={() =>
              onUpdateSettings({ stealthOverlayActive: !settings.stealthOverlayActive })
            }
            className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
              settings.stealthOverlayActive
                ? 'bg-sky-500/15 text-sky-300'
                : 'text-slate-300 hover:bg-slate-800 hover:text-white'
            }`}
          >
            {settings.stealthOverlayActive ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
            <span>{settings.stealthOverlayActive ? 'Translucent On' : 'Translucent'}</span>
          </button>

          <button
            type="button"
            onClick={openDocumentPiP}
            aria-label={pipActive ? 'Floating PiP open' : 'Open floating PiP overlay'}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{pipActive ? 'PiP Open' : 'Float PiP'}</span>
          </button>

          <button
            type="button"
            onClick={() => onUpdateSettings({ panicHidden: true })}
            title={`Hide & cloak immediately (${activeShortcut})`}
            aria-label={`Hide overlay (${activeShortcut})`}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            <EyeOff className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Hide ({activeShortcut})</span>
          </button>
        </div>
      </div>

      {showAppearance && (
        <div className="space-y-4 border-b border-slate-800/80 bg-[#090C10]/80 px-4 py-3.5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label className="flex flex-col gap-1.5 text-xs text-slate-400">
              <span className="flex justify-between">
                <span>Overlay Opacity</span>
                <span className="font-mono tabular-nums text-slate-200">
                  {Math.round(settings.opacity * 100)}%
                </span>
              </span>
              <input
                type="range"
                min={0.35}
                max={0.98}
                step={0.05}
                value={settings.opacity}
                onChange={(e) => onUpdateSettings({ opacity: Number(e.target.value) })}
                className="accent-sky-400"
              />
            </label>

            <label className="flex flex-col gap-1.5 text-xs text-slate-400">
              <span className="flex justify-between">
                <span>Teleprompter Text</span>
                <span className="font-mono tabular-nums text-slate-200">{settings.fontSize}px</span>
              </span>
              <input
                type="range"
                min={14}
                max={22}
                step={1}
                value={settings.fontSize}
                onChange={(e) => onUpdateSettings({ fontSize: Number(e.target.value) })}
                className="accent-sky-400"
              />
            </label>

            <div className="flex flex-col justify-between gap-1.5 text-xs text-slate-400">
              <span>When Shortcut Pressed</span>
              <div
                role="group"
                aria-label="Hide shortcut scope"
                className="grid grid-cols-2 gap-1 rounded-lg border border-slate-800 bg-[#11161E] p-1"
              >
                <button
                  type="button"
                  onClick={() => onUpdateSettings({ cloakWorkspaceOnHide: true })}
                  className={`min-h-[30px] rounded px-2 text-[11px] font-medium transition-colors ${
                    settings.cloakWorkspaceOnHide !== false
                      ? 'bg-[#1A212D] text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Cloak Entire App
                </button>
                <button
                  type="button"
                  onClick={() => onUpdateSettings({ cloakWorkspaceOnHide: false })}
                  className={`min-h-[30px] rounded px-2 text-[11px] font-medium transition-colors ${
                    settings.cloakWorkspaceOnHide === false
                      ? 'bg-[#1A212D] text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  HUD Only
                </button>
              </div>
            </div>
          </div>

          {/* Custom Command Shortcut Configurator */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800/80 pt-3">
            <div className="space-y-0.5">
              <p className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                <Keyboard className="h-3.5 w-3.5 text-sky-400" />
                Hide / Unhide Command Shortcut:{' '}
                <span className="rounded border border-slate-700 bg-[#11161E] px-2 py-0.5 font-mono text-[11px] text-sky-300">
                  {activeShortcut}
                </span>
              </p>
              <p className="text-[11px] text-slate-400">
                {shortcutNotice ||
                  'Works globally inside this app tab—switch quickly between blank scratchpad and teleprompter.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setShortcutNotice(null);
                  setRecordingMode(!isRecordingShortcut);
                }}
                className={`min-h-[34px] rounded-lg border px-3 py-1 text-xs font-medium transition-colors ${
                  isRecordingShortcut
                    ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                    : 'border-slate-700 bg-[#11161E] text-slate-200 hover:border-slate-600'
                }`}
              >
                {isRecordingShortcut ? 'Press keys now (Esc cancels)...' : 'Record Custom Shortcut'}
              </button>

              {(['Alt+H', 'Ctrl+Shift+H', 'Ctrl+Shift+Space', 'F9'] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setRecordingMode(false);
                    setShortcutNotice(`Shortcut set to ${preset}`);
                    onUpdateSettings({ toggleShortcut: preset });
                  }}
                  className={`min-h-[34px] rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                    activeShortcut === preset
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                      : 'border-slate-800 bg-[#11161E] text-slate-400 hover:border-slate-700 hover:text-slate-200'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {pipNotice && (
        <div className="border-b border-slate-800 bg-slate-900/70 px-4 py-2 text-xs text-slate-300">
          {pipNotice}
        </div>
      )}

      {/* Main Teleprompter Body: Question First, Then Professional Answer */}
      <div className="p-4 sm:p-5">
        {(() => {
          const displayedQuestion = isGenerating
            ? activeQuestion || answer?.question || null
            : answer?.question || activeQuestion || null;

          if (!displayedQuestion && !isGenerating) {
            return (
              <div className="py-6 text-center">
                <p className="text-sm font-medium text-slate-200">
                  {isListening
                    ? engagementType === 'consulting'
                      ? 'Listening automatically for client questions...'
                      : 'Listening automatically for interviewer questions...'
                    : engagementType === 'consulting'
                    ? 'Ready for live client call audio or advisory question prompt'
                    : 'Ready for live interviewer audio or manual question prompt'}
                </p>
                <p className="mt-1 text-xs text-slate-400">
                  {(() => {
                    const idleHint =
                      engagementType === 'consulting'
                        ? 'Client questions appear here first, followed automatically by NDA-safe advisory talking points.'
                        : 'Once a question is heard, it appears here first, followed automatically by your professional read-aloud answer.';
                    return isListening ? (
                      <HearingPreview store={interimTextStore} fallback={idleHint} />
                    ) : (
                      idleHint
                    );
                  })()}
                </p>
              </div>
            );
          }

          return (
            <div className="space-y-4">
              {/* 1. Question Shown First */}
              {displayedQuestion && (
                <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-slate-800/90 bg-[#090C10] px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] font-medium uppercase tracking-wider text-sky-400">
                      Question
                    </p>
                    <p className="mt-1 text-sm font-semibold leading-snug text-white">
                      {displayedQuestion}
                    </p>
                  </div>

                  {!isGenerating && answer && !answer.deepThinking && answer.source === 'live' && (
                    <button
                      type="button"
                      onClick={() => onEscalateDeepThinking(answer.question)}
                      className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-[#1A212D] px-3 py-1 text-xs font-medium text-sky-300 transition-colors hover:border-sky-500/40 hover:text-sky-200 whitespace-nowrap"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Deep Thinking Upgrade
                    </button>
                  )}
                </div>
              )}

              {/* 2. Followed by the Professional Answer */}
              {isGenerating && (
                <StreamingAnswerBody
                  store={streamingTextStore}
                  engagementType={engagementType}
                  fontSize={settings.fontSize}
                />
              )}

              {!isGenerating && answer && (
                <>
                  <div className="space-y-2 pt-1">
                    <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                      {engagementType === 'consulting' ? 'Advisory Guidance' : 'Professional Answer'}
                    </p>
                    <div
                      style={{ fontSize: `${settings.fontSize}px` }}
                      className="leading-relaxed text-[#F8FAFC] max-w-[72ch]"
                    >
                      {answer.spokenAnswer}
                    </div>
                  </div>

                  {/* Anchor Cues */}
                  {answer.keyBullets.length > 0 && (
                    <div className="border-t border-slate-800/80 pt-3">
                      <p className="mb-2 text-xs font-medium text-slate-400">Key Anchor Cues</p>
                      <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {answer.keyBullets.map((bullet, idx) => (
                          <li
                            key={idx}
                            className="flex items-start gap-2 text-xs leading-relaxed text-slate-300"
                          >
                            <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-sky-400" />
                            <span>{bullet}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Technical Code Snippet */}
                  {answer.codeSnippet && (
                    <div className="rounded-lg border border-slate-800 bg-[#090C10]">
                      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2 text-xs text-slate-400">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-slate-200">
                            {answer.codeSnippet.language}
                          </span>
                          {answer.codeSnippet.complexity && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono text-[11px] text-sky-300">
                                {answer.codeSnippet.complexity}
                              </span>
                            </>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCopyCode(answer.codeSnippet!.code)}
                          className="inline-flex min-h-[32px] items-center gap-1.5 rounded px-2 py-1 text-xs text-slate-300 hover:bg-slate-800 hover:text-white"
                        >
                          {copiedCode ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-400" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" />
                              Copy
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="overflow-x-auto p-3 text-xs leading-relaxed text-slate-200 font-mono">
                        <code>{answer.codeSnippet.code}</code>
                      </pre>
                    </div>
                  )}

                  {/* Behavioral STAR Breakdown */}
                  {answer.starBreakdown && (
                    <div className="grid grid-cols-1 gap-2.5 border-t border-slate-800/80 pt-3 sm:grid-cols-2">
                      {(['situation', 'task', 'action', 'result'] as const).map((field) => (
                        <div
                          key={field}
                          className="rounded-lg border border-slate-800/90 bg-[#090C10] p-3"
                        >
                          <p className="text-[11px] font-semibold capitalize text-sky-400">
                            {field}
                          </p>
                          <p className="mt-1 text-xs leading-relaxed text-slate-300">
                            {answer.starBreakdown![field]}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* System Design Diagram */}
                  {answer.architectureDiagram && (
                    <ArchitectureDiagramView diagram={answer.architectureDiagram} />
                  )}

                  {/* Dataset Grounding Citations */}
                  {answer.citations && answer.citations.length > 0 && (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-slate-800/80 pt-3 text-xs text-slate-400">
                      <span className="inline-flex items-center gap-1.5 font-medium text-sky-400">
                        <Database className="h-3.5 w-3.5" />
                        Grounded From:
                      </span>
                      {answer.citations.map((cit, idx) => (
                        <React.Fragment key={cit.entryId}>
                          {idx > 0 && <span aria-hidden="true">·</span>}
                          <span
                            className="text-slate-200"
                            title={
                              cit.matchedTerms.length > 0
                                ? `Matched: ${cit.matchedTerms.join(', ')}`
                                : undefined
                            }
                          >
                            {cit.title}{' '}
                            <span className="font-mono text-[10px] text-slate-400">
                              ({cit.entryType === 'star' ? 'STAR' : 'Q&A'})
                            </span>
                          </span>
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  {/* Calibrated Rubric Audit Strip */}
                  {answer.rubricAudit && (
                    <div
                      data-testid="rubric-audit-strip"
                      className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3 text-xs"
                    >
                      {answer.rubricAudit.status === 'pending' && (
                        <span className="inline-flex items-center gap-1.5 text-slate-400">
                          <ShieldCheck className="h-3.5 w-3.5 text-sky-400 animate-pulse" />
                          Running calibrated grounding &amp; rubric audit...
                        </span>
                      )}

                      {answer.rubricAudit.status === 'unavailable' && (
                        <span className="text-slate-500">
                          Calibrated rubric audit unavailable right now (live answer shown unaudited).
                        </span>
                      )}

                      {answer.rubricAudit.status === 'complete' && (
                        <>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-300 tabular-nums">
                            <span className="inline-flex items-center gap-1 font-medium text-slate-200">
                              <ShieldCheck
                                className={`h-3.5 w-3.5 ${
                                  answer.rubricAudit.groundingPassed
                                    ? 'text-emerald-400'
                                    : 'text-amber-400'
                                }`}
                              />
                              Rubric
                            </span>
                            <span
                              className={
                                answer.rubricAudit.groundingPassed
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                              }
                            >
                              Grounding {answer.rubricAudit.groundingAdherence.toFixed(1)}/3
                            </span>
                            <span className="text-slate-400">
                              Directness{' '}
                              <span className="text-slate-200">
                                {answer.rubricAudit.questionDirectness.toFixed(1)}/3
                              </span>
                            </span>
                            <span className="text-slate-400">
                              Rigor{' '}
                              <span className="text-slate-200">
                                {answer.rubricAudit.rigorDepth.toFixed(1)}/3
                              </span>
                            </span>
                            <span className="text-slate-400">
                              Cadence{' '}
                              <span className="text-slate-200">
                                {answer.rubricAudit.teleprompterFit.toFixed(1)}/3
                              </span>
                            </span>
                            {answer.citations && answer.citations.length > 0 && (
                              <span className="text-slate-400">
                                Dataset Match{' '}
                                <span
                                  className={
                                    answer.rubricAudit.datasetUtilizationRate >= 50
                                      ? 'text-emerald-400'
                                      : 'text-amber-400'
                                  }
                                >
                                  {answer.rubricAudit.datasetUtilizationRate}%
                                </span>
                              </span>
                            )}
                            {answer.rubricAudit.auditNotes[0] && (
                              <span className="text-slate-400">
                                · {answer.rubricAudit.auditNotes[0]}
                              </span>
                            )}
                          </div>

                          {(answer.rubricAudit.needsReground ||
                            !answer.rubricAudit.groundingPassed) &&
                            onRegroundWithDataset && (
                              <button
                                type="button"
                                onClick={() => onRegroundWithDataset(answer.question)}
                                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-950/30 px-2.5 py-1 text-xs font-medium text-amber-200 transition-colors hover:border-amber-400 hover:text-white whitespace-nowrap"
                              >
                                <RotateCcw className="h-3 w-3" />
                                Re-ground with Dataset
                              </button>
                            )}
                        </>
                      )}
                    </div>
                  )}

                  {/* Coaching Tips */}
                  {answer.coachingTips.length > 0 && (
                    <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-slate-800/80 pt-3 text-xs text-slate-400">
                      {answer.coachingTips.map((tip, idx) => (
                        <span key={idx}>Coach note: {tip}</span>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })()}
      </div>
    </section>
  );
};

/** Memoised: re-renders only when answer/settings/status props change. */
export const StealthOverlayHud = React.memo(StealthOverlayHudInner);
