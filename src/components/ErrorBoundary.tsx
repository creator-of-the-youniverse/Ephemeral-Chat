import React, { Component, ErrorInfo, ReactNode } from 'react';
import { DoorClosed, RefreshCw } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  errorMessage: string;
  isResetting: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  declare props: Props;
  declare setState: (state: Partial<State>) => void;
  state: State;

  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
      isResetting: false,
    };
  }

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected rendering error occurred.',
      isResetting: false,
    };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('ErrorBoundary caught an unhandled error:', error, errorInfo);
  }

  public componentDidMount() {
    window.addEventListener('error', this.handleWindowError);
    window.addEventListener('unhandledrejection', this.handlePromiseRejection);
  }

  public componentWillUnmount() {
    window.removeEventListener('error', this.handleWindowError);
    window.removeEventListener('unhandledrejection', this.handlePromiseRejection);
  }

  private handleWindowError = (event: ErrorEvent) => {
    // Only capture real errors, ignore cross-origin or harmless resize observer notices
    if (event.message && !event.message.includes('ResizeObserver') && !event.message.includes('Script error.')) {
      console.warn('Captured window error in ErrorBoundary:', event.error || event.message);
    }
  };

  private handlePromiseRejection = (event: PromiseRejectionEvent) => {
    console.warn('Unhandled promise rejection in application:', event.reason);
  };

  private handleReset = async () => {
    this.setState({ isResetting: true });

    // Clear stale service workers and Cache Storage so a cached broken bundle
    // can never trap the installed homescreen app in a reset loop.
    try {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations.map((reg) => reg.unregister().catch(() => false)));
      }
    } catch {
      // ignore SW cleanup errors
    }

    try {
      if (typeof window !== 'undefined' && 'caches' in window && window.caches) {
        const cacheKeys = await window.caches.keys();
        await Promise.all(cacheKeys.map((key) => window.caches.delete(key).catch(() => false)));
      }
    } catch {
      // ignore Cache Storage cleanup errors
    }

    try {
      window.sessionStorage?.removeItem('pwa_boot_retries');
    } catch {
      // ignore
    }

    try {
      window.location.replace(`/?r=${Date.now()}`);
    } catch {
      try {
        window.location.href = '/';
      } catch {
        window.location.reload();
      }
    }
  };

  public render() {
    if (this.state.hasError) {
      return (
        <main className="min-h-[100dvh] w-full bg-zinc-950 text-zinc-100 flex flex-col items-center justify-center p-6 text-center">
          <div
            className="w-16 h-16 rounded-3xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-emerald-400 mb-4 shadow-xl"
            aria-hidden="true"
          >
            <DoorClosed className="w-8 h-8" />
          </div>
          <h1 className="text-xl sm:text-2xl font-semibold text-zinc-100 mb-2">
            PrivaChat Session Reset
          </h1>
          <p className="text-xs sm:text-sm text-zinc-400 max-w-sm mb-4 leading-relaxed">
            The application encountered an unexpected error. Any previous ephemeral conversation remains cryptographically cleared.
          </p>
          {this.state.errorMessage && (
            <p className="text-[11px] font-mono text-zinc-500 bg-zinc-900/80 border border-zinc-800 rounded-lg px-3 py-1.5 max-w-sm mb-6 break-words">
              {this.state.errorMessage}
            </p>
          )}
          <button
            onClick={this.handleReset}
            disabled={this.state.isResetting}
            className="min-h-[44px] px-6 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-zinc-950 font-bold text-xs sm:text-sm transition cursor-pointer flex items-center gap-2 shadow-lg shadow-emerald-500/20 active:scale-95"
            aria-label="Clear cache, reload, and return to PrivaChat home"
          >
            <RefreshCw className={`w-4 h-4 ${this.state.isResetting ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{this.state.isResetting ? 'Resetting...' : 'Return to PrivaChat'}</span>
          </button>
        </main>
      );
    }

    return this.props.children;
  }
}
