import React, { useState } from 'react';
import { Download, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-700 bg-[#11161E] px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-[#1A212D] whitespace-nowrap shrink-0"
      >
        <Download className="h-3.5 w-3.5 text-sky-400" />
        Install App
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setShowGuide(true)}
        className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-800 bg-[#11161E] px-3 py-2 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-white whitespace-nowrap shrink-0"
      >
        <Smartphone className="h-3.5 w-3.5 text-sky-400" />
        <span className="hidden sm:inline">{isIOS ? 'Install on iOS' : 'Mobile & Desktop App'}</span>
        <span className="sm:hidden">Install</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-guide-title"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-800 bg-[#11161E] p-6 shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 id="pwa-guide-title" className="font-display text-base font-semibold text-white">
                  Install Kestrel on Mobile or Desktop
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  Run as a standalone offline companion outside desktop screen shares.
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
              <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
                <p className="font-medium text-white">iPhone / iPad (iOS Safari)</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">
                  Tap the Share icon in Safari, then choose Add to Home Screen for full offline
                  standalone mode.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
                <p className="font-medium text-white">Android (Chrome) & Desktop</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">
                  Open the browser menu and select Install App or Add to Home Screen. Running on
                  your phone keeps the assistant physically separate from laptop screen recording.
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
