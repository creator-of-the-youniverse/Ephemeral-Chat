import { useEffect, useState, useCallback } from 'react';
import { announce } from '../lib/announcer';
import { speakVoicePrompt } from '../lib/speech';
import { playInstallPromptChime, playInstallSuccess } from '../lib/sound';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

declare global {
  interface Window {
    __deferredInstallPrompt?: BeforeInstallPromptEvent | null;
  }
}

export function checkIsStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const matchesStandalone =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches;
    const iosStandalone =
      typeof window.navigator !== 'undefined' &&
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    const androidReferrer =
      typeof document !== 'undefined' &&
      typeof document.referrer === 'string' &&
      document.referrer.includes('android-app://');
    return matchesStandalone || iosStandalone || androidReferrer;
  } catch {
    return false;
  }
}

function detectIOS(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const userAgent = (window.navigator?.userAgent || '').toLowerCase();
    return /iphone|ipad|ipod/.test(userAgent);
  } catch {
    return false;
  }
}

// Shared module-level store so all components stay in sync and capture early events
let sharedPrompt: BeforeInstallPromptEvent | null =
  typeof window !== 'undefined' && window.__deferredInstallPrompt
    ? window.__deferredInstallPrompt
    : null;
let sharedIsInstalled: boolean = checkIsStandalone();
let hasAnnouncedPrompt = false;
let listenersInitialized = false;
const subscribers = new Set<() => void>();

function notifySubscribers() {
  subscribers.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore subscriber errors
    }
  });
}

function announceInstallAvailableOnce() {
  if (hasAnnouncedPrompt || checkIsStandalone()) return;
  hasAnnouncedPrompt = true;
  setTimeout(() => {
    if (!sharedPrompt || sharedIsInstalled) return;
    try {
      playInstallPromptChime();
      const message =
        'PrivaChat is ready to install. Tap Install App or press Alt plus I to install it now.';
      announce(message, 'polite');
      speakVoicePrompt(message);
    } catch {
      // ignore audio/speech errors
    }
  }, 800);
}

function initGlobalListeners() {
  if (listenersInitialized || typeof window === 'undefined') return;
  listenersInitialized = true;

  try {
    // Sync any prompt captured in index.html before React loaded
    if (window.__deferredInstallPrompt && !sharedIsInstalled) {
      sharedPrompt = window.__deferredInstallPrompt;
      announceInstallAvailableOnce();
    }

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      if (checkIsStandalone()) return;
      sharedPrompt = e as BeforeInstallPromptEvent;
      window.__deferredInstallPrompt = sharedPrompt;
      notifySubscribers();
      announceInstallAvailableOnce();
    };

    const handleEarlyCaptured = () => {
      if (checkIsStandalone()) return;
      if (window.__deferredInstallPrompt) {
        sharedPrompt = window.__deferredInstallPrompt;
        notifySubscribers();
        announceInstallAvailableOnce();
      }
    };

    const handleAppInstalled = () => {
      sharedIsInstalled = true;
      sharedPrompt = null;
      window.__deferredInstallPrompt = null;
      notifySubscribers();
      try {
        playInstallSuccess();
        const message = 'PrivaChat was successfully installed to your home screen.';
        announce(message, 'assertive');
        speakVoicePrompt(message);
      } catch {
        // ignore audio/speech errors
      }
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('privachat:install-prompt-ready', handleEarlyCaptured);
    window.addEventListener('appinstalled', handleAppInstalled);
    window.addEventListener('privachat:app-installed', handleAppInstalled);
  } catch (err) {
    console.warn('PWA listener initialization notice:', err);
  }
}

export function usePWAInstall() {
  const [, forceUpdate] = useState(0);
  const [isIOS] = useState<boolean>(() => detectIOS());

  useEffect(() => {
    initGlobalListeners();

    const sync = () => forceUpdate((n) => n + 1);
    subscribers.add(sync);

    // Sync immediately in case state changed between render and effect
    if (window.__deferredInstallPrompt && !sharedPrompt && !sharedIsInstalled) {
      sharedPrompt = window.__deferredInstallPrompt;
      sync();
    }

    return () => {
      subscribers.delete(sync);
    };
  }, []);

  const install = useCallback(async (): Promise<boolean> => {
    const promptEvent = sharedPrompt || window.__deferredInstallPrompt || null;

    if (!promptEvent) {
      return false;
    }

    try {
      // Trigger the browser's native install dialog immediately within the user gesture
      await promptEvent.prompt();
      const { outcome } = await promptEvent.userChoice;

      // Each BeforeInstallPromptEvent can only be prompted once
      sharedPrompt = null;
      window.__deferredInstallPrompt = null;

      if (outcome === 'accepted') {
        sharedIsInstalled = true;
        notifySubscribers();
        playInstallSuccess();
        const successMsg =
          'PrivaChat has been installed. You can now open it directly from your home screen.';
        announce(successMsg, 'assertive');
        speakVoicePrompt(successMsg);
        return true;
      } else {
        notifySubscribers();
        announce('Installation cancelled.', 'polite');
        return false;
      }
    } catch (err) {
      console.warn('PWA install error:', err);
      sharedPrompt = null;
      window.__deferredInstallPrompt = null;
      notifySubscribers();
      return false;
    }
  }, []);

  return {
    isInstallable: !!sharedPrompt && !sharedIsInstalled,
    isInstalled: sharedIsInstalled,
    isIOS,
    install,
  };
}

export function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}
