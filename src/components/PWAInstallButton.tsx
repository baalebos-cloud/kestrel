import React, { useState } from 'react';
import { Download, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  toggleShortcut?: string;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({
  toggleShortcut = 'Alt+H',
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  return (
    <>
      {isInstallable ? (
        <button
          type="button"
          onClick={install}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-700 bg-[#11161E] px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-[#1A212D] whitespace-nowrap shrink-0"
        >
          <Download className="h-3.5 w-3.5 text-sky-400" />
          Install App
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setShowGuide(true)}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-800 bg-[#11161E] px-3 py-2 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-white whitespace-nowrap shrink-0"
        >
          <Smartphone className="h-3.5 w-3.5 text-sky-400" />
          <span className="hidden sm:inline">
            {isIOS ? 'Zero-Detection Mobile App' : 'Stealth & 2nd-Device Setup'}
          </span>
          <span className="sm:hidden">2nd-Device</span>
        </button>
      )}

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-guide-title"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-800 bg-[#11161E] p-6 shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 id="pwa-guide-title" className="font-display text-base font-semibold text-white">
                  Zero-Detection & Screen-Share Setup
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  How to stay undetected on Turing, HackerRank, and mandatory Entire Screen shares.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Close install instructions"
                className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-sm text-slate-300">
              <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 p-3">
                <p className="text-xs font-semibold text-amber-300">
                  When Entire Screen Sharing or Focus Monitoring Is Required
                </p>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  Web apps running on the same laptop appear in full-desktop screen shares, and
                  strict coding platforms detect Alt+Tab / browser focus changes. Browser code
                  cannot override OS screen capture.
                </p>
              </div>

              <div className="rounded-lg border border-sky-500/30 bg-[#090C10] p-3">
                <p className="text-xs font-semibold text-sky-300">
                  Recommended: Air-Gapped 2nd-Device Companion (Undetectable)
                </p>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  Open this URL on your phone or tablet below your webcam and install it as a
                  standalone app (Safari Share → Add to Home Screen, or Chrome → Install App). Keep
                  interviewer audio on laptop speakers so your phone mic captures questions passively
                  with zero extra browser tabs or focus switches on your interview computer.
                </p>
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
                <p className="text-xs font-medium text-white">
                  Desktop Quick Cloak Shortcut ({toggleShortcut})
                </p>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">
                  When screen share is off or limited to a single app window, press{' '}
                  <span className="font-mono text-slate-200">{toggleShortcut}</span> anytime to
                  instantly cloak this entire workspace into a blank notes scratchpad. Change your
                  shortcut inside HUD Display settings.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="mt-5 w-full min-h-[44px] rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 transition-colors hover:bg-sky-400"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </>
  );
};
