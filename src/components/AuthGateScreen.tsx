import React from 'react';
import { Database, Lock, ShieldCheck, Sparkles } from 'lucide-react';

interface AuthGateScreenProps {
  onSignIn: () => void;
  onRedirectSignIn?: () => void;
  isSigningIn: boolean;
  error: string | null;
}

export const AuthGateScreen: React.FC<AuthGateScreenProps> = ({
  onSignIn,
  onRedirectSignIn,
  isSigningIn,
  error,
}) => {
  return (
    <div className="min-h-screen bg-[#090C10] text-[#F3F6FA] flex flex-col justify-between px-4 pt-[calc(2rem+env(safe-area-inset-top,0px))] pb-[calc(2rem+env(safe-area-inset-bottom,0px))] sm:px-8">
      <header className="mx-auto flex w-full max-w-4xl items-center justify-between border-b border-slate-800/80 pb-4">
        <span className="font-display text-lg font-bold tracking-tight text-white">Kestrel</span>
        <span className="font-mono text-xs text-slate-400">Multi-User Private Vaults</span>
      </header>

      <main className="mx-auto my-10 w-full max-w-4xl grid grid-cols-1 gap-8 lg:grid-cols-12 items-center">
        <div className="lg:col-span-7 space-y-5">
          <p className="font-mono text-xs uppercase tracking-wider text-sky-400">
            Interview Copilot · Personal Ground Truth
          </p>
          <h1 className="font-display text-3xl font-bold tracking-tight text-white sm:text-4xl">
            Live interview answers grounded in your real Q&amp;A and STAR history.
          </h1>
          <p className="text-sm leading-relaxed text-slate-300 max-w-xl">
            Sign in with Google to unlock your isolated personal vault. Upload Q&amp;A pairs,
            STAR story banks, resumes, and target job descriptions without mixing data across
            teammates or devices.
          </p>

          <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-3 text-xs text-slate-300">
            <div className="border-l border-slate-800 pl-3 space-y-1">
              <div className="flex items-center gap-1.5 font-medium text-white">
                <Lock className="h-3.5 w-3.5 text-sky-400" />
                Isolated Per User
              </div>
              <p className="text-slate-400 leading-relaxed">
                Separate stories, resumes, and transcripts locked to your account.
              </p>
            </div>
            <div className="border-l border-slate-800 pl-3 space-y-1">
              <div className="flex items-center gap-1.5 font-medium text-white">
                <Database className="h-3.5 w-3.5 text-sky-400" />
                Hybrid Retrieval
              </div>
              <p className="text-slate-400 leading-relaxed">
                Vector + exact metric matching pins your verified project numbers.
              </p>
            </div>
            <div className="border-l border-slate-800 pl-3 space-y-1">
              <div className="flex items-center gap-1.5 font-medium text-white">
                <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                Calibrated Audits
              </div>
              <p className="text-slate-400 leading-relaxed">
                Async rubric scoring flags ungrounded claims post-stream.
              </p>
            </div>
          </div>
        </div>

        <div className="lg:col-span-5">
          <div className="rounded-xl border border-slate-800 bg-[#11161E] p-6 space-y-5">
            <div className="space-y-1">
              <h2 className="font-display text-base font-semibold text-white">
                Sign in to your private vault
              </h2>
              <p className="text-xs text-slate-400">
                Existing browser data on this device can be imported privately after sign-in.
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs leading-relaxed text-rose-200"
              >
                {error}
              </div>
            )}

            <div className="space-y-2.5">
              <button
                type="button"
                onClick={onSignIn}
                disabled={isSigningIn}
                className="inline-flex w-full min-h-[44px] items-center justify-center gap-2.5 rounded-lg bg-sky-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-60"
              >
                <Sparkles className="h-4 w-4" />
                <span>{isSigningIn ? 'Signing in...' : 'Continue with Google'}</span>
              </button>

              {onRedirectSignIn && (
                <button
                  type="button"
                  onClick={onRedirectSignIn}
                  disabled={isSigningIn}
                  className="inline-flex w-full min-h-[36px] items-center justify-center rounded-lg border border-slate-800 bg-[#090C10] px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-white disabled:opacity-50"
                >
                  Having popup trouble on mobile? Try redirect sign-in
                </button>
              )}
            </div>

            <p className="text-[11px] leading-relaxed text-slate-500">
              Each person signs in with their own Google account so personal Q&amp;A banks,
              resumes, and session recordings stay strictly private. On phones, open the Shared
              App URL in Chrome or Safari rather than an in-app webview.
            </p>
          </div>
        </div>
      </main>

      <footer className="mx-auto flex w-full max-w-4xl items-center justify-between border-t border-slate-800/80 pt-4 text-[11px] text-slate-500">
        <span>Kestrel Interview Copilot</span>
        <span>Synced Private Cloud + Offline Read Cache</span>
      </footer>
    </div>
  );
};
