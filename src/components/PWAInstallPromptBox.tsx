import React, { useState } from 'react';
import { Download, Share, X, Volume2 } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { safeGetSessionStorage, safeSetSessionStorage } from '../lib/safeStorage';
import { speakVoicePrompt } from '../lib/speech';
import { playInstallPromptChime } from '../lib/sound';
import { announce } from '../lib/announcer';

const DISMISSED_KEY = 'privachat_install_prompt_dismissed';

interface PWAInstallPromptBoxProps {
  onDismiss?: () => void;
}

export const PWAInstallPromptBox: React.FC<PWAInstallPromptBoxProps> = ({
  onDismiss,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [isDismissed, setIsDismissed] = useState<boolean>(() => {
    return safeGetSessionStorage(DISMISSED_KEY) === 'true';
  });
  const [showIOSModal, setShowIOSModal] = useState(false);

  // Only show the pop-up when the browser can actually perform a direct install
  // (or on iOS Safari where Apple requires the Share sheet).
  // Never show a false install prompt when beforeinstallprompt is unavailable.
  if (isInstalled || isDismissed || (!isInstallable && !isIOS)) {
    return null;
  }

  const handleDismiss = () => {
    setIsDismissed(true);
    safeSetSessionStorage(DISMISSED_KEY, 'true');
    announce('Install prompt dismissed.', 'polite');
    onDismiss?.();
  };

  const handleInstall = async () => {
    // If Chromium / Android / Desktop native install prompt is available, trigger it directly
    if (isInstallable) {
      const success = await install();
      if (success) {
        setIsDismissed(true);
      }
      return;
    }

    // iOS Safari (WebKit does not support programmatic beforeinstallprompt)
    if (isIOS) {
      setShowIOSModal(true);
      playInstallPromptChime();
      const msg =
        'To install on iOS Safari, tap Share in the bottom toolbar, then select Add to Home Screen.';
      announce(msg, 'assertive');
      speakVoicePrompt(msg);
    }
  };

  const handleReplayVoicePrompt = () => {
    playInstallPromptChime();
    const instructions =
      'To install PrivaChat on your iPhone or iPad: Tap the Share button in Safari bottom toolbar. Then scroll down and select Add to Home Screen, and tap Add in the top right.';
    announce(instructions, 'polite');
    speakVoicePrompt(instructions, { force: true });
  };

  return (
    <>
      <div
        role="region"
        aria-label="Install App Prompt"
        className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-6 sm:w-96 z-40 rounded-2xl bg-zinc-900/98 border border-emerald-500/40 p-4 shadow-2xl backdrop-blur-md animate-fade-in text-left space-y-3"
      >
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 flex-shrink-0 shadow-inner">
              <Download className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <h4 className="font-semibold text-xs sm:text-sm text-zinc-100">
                  Install PrivaChat
                </h4>
                <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[9px] font-bold uppercase tracking-wider">
                  App
                </span>
              </div>
              <p className="text-[11px] text-zinc-400 leading-tight mt-0.5">
                Install as a standalone app for fast launch &amp; full-screen private chat.
              </p>
            </div>
          </div>

          <button
            onClick={handleDismiss}
            className="p-1 rounded-lg text-zinc-400 hover:text-zinc-200 transition cursor-pointer -mt-1 -mr-1"
            aria-label="Close install prompt"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-2 pt-0.5">
          <button
            onClick={handleInstall}
            className="min-h-[44px] flex-1 py-2 px-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-bold text-xs transition flex items-center justify-center gap-1.5 shadow-md shadow-emerald-500/20 active:scale-95 cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            <span>{isInstallable ? 'Install App' : 'Install on iOS'}</span>
          </button>

          <button
            onClick={handleDismiss}
            className="min-h-[44px] py-2 px-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs font-medium transition cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      </div>

      {/* iOS Step-by-Step Modal */}
      {showIOSModal && (
        <div
          role="presentation"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-xs p-4 animate-fade-in"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="ios-banner-guide-title"
            className="w-full max-w-sm rounded-2xl bg-zinc-900 border border-zinc-700/80 p-6 shadow-2xl text-left space-y-4"
          >
            <div className="flex items-center justify-between pb-2 border-b border-zinc-800">
              <div className="flex items-center gap-2">
                <Share className="w-5 h-5 text-emerald-400" />
                <h3 id="ios-banner-guide-title" className="font-semibold text-sm text-zinc-100">
                  Install on iOS Safari
                </h3>
              </div>
              <button
                onClick={() => setShowIOSModal(false)}
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-200 cursor-pointer"
                aria-label="Close iOS guide"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5 text-xs text-zinc-300">
              <div className="p-2 rounded-xl bg-zinc-950 border border-zinc-800 flex items-start gap-2">
                <span className="font-bold text-emerald-400">1.</span>
                <p>
                  Tap the <strong>Share</strong> button <Share className="w-3 h-3 text-emerald-400 inline" /> in Safari&apos;s bottom bar.
                </p>
              </div>
              <div className="p-2 rounded-xl bg-zinc-950 border border-zinc-800 flex items-start gap-2">
                <span className="font-bold text-emerald-400">2.</span>
                <p>
                  Scroll down and select <strong>&quot;Add to Home Screen&quot;</strong>.
                </p>
              </div>
              <div className="p-2 rounded-xl bg-zinc-950 border border-zinc-800 flex items-start gap-2">
                <span className="font-bold text-emerald-400">3.</span>
                <p>
                  Tap <strong>&quot;Add&quot;</strong> in the top right corner.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={handleReplayVoicePrompt}
                className="min-h-[44px] flex-1 py-2 px-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>Voice Guide</span>
              </button>
              <button
                type="button"
                onClick={() => setShowIOSModal(false)}
                className="min-h-[44px] py-2 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 text-xs font-bold transition cursor-pointer"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
