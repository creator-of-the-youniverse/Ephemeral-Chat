/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deferred PWA Service Worker Registration
 * Runs strictly after the initial React render and window load are complete
 * so it never blocks startup and cleanly registers the right SW in dev & prod.
 */

import { registerSW } from 'virtual:pwa-register';

let hasRegistered = false;

export function registerAppServiceWorker(): void {
  if (hasRegistered) return;
  hasRegistered = true;

  try {
    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator) ||
      !navigator.serviceWorker ||
      typeof navigator.serviceWorker.register !== 'function'
    ) {
      return;
    }

    const runRegistration = () => {
      try {
        if (import.meta.env.PROD) {
          registerSW({
            immediate: true,
            onNeedRefresh() {
              console.log('PrivaChat update available.');
            },
            onOfflineReady() {
              console.log('PrivaChat is ready for offline use.');
            },
            onRegisterError(err) {
              console.warn('PWA service worker register error:', err);
            },
          });
        } else {
          // In development mode, register the clean pass-through /sw.js served by server.ts
          // so PWA installability works without caching stale dist bundles
          navigator.serviceWorker
            .register('/sw.js', { scope: '/' })
            .catch((err) => {
              console.warn('Dev service worker registration notice:', err);
            });
        }
      } catch (err) {
        console.warn('PWA service worker registration notice:', err);
      }
    };

    if (typeof document !== 'undefined' && document.readyState === 'complete') {
      runRegistration();
    } else {
      window.addEventListener('load', runRegistration, { once: true });
    }
  } catch (err) {
    console.warn('Service worker initialization skipped:', err);
  }
}
