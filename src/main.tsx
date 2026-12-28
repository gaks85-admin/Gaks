import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import { registerSW } from 'virtual:pwa-register';

function sanitizeClientErrorMessage(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : 'Unknown runtime error';
  return msg
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/([?&](?:token|key|apikey|access_token|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(0, 280);
}

function renderFatalFallback(target: HTMLElement, rawError: unknown) {
  const safeMessage = sanitizeClientErrorMessage(rawError);
  target.textContent = '';

  const wrapper = document.createElement('div');
  wrapper.className = 'min-h-svh bg-black text-white flex flex-col items-center justify-center p-6 text-center font-sans overflow-x-clip';

  const badge = document.createElement('div');
  badge.className = 'w-14 h-14 rounded-2xl bg-rose-500/10 border border-rose-500/25 text-rose-400 flex items-center justify-center mb-4 text-sm font-bold';
  badge.textContent = 'ERR';

  const heading = document.createElement('h1');
  heading.className = 'text-lg font-bold mb-2 tracking-tight';
  heading.textContent = 'Unable to Start Application';

  const desc = document.createElement('p');
  desc.className = 'text-xs text-zinc-400 max-w-sm mb-4 leading-relaxed';
  desc.textContent = 'A startup error prevented Gaks AI from rendering. Reloading usually clears stale cached assets.';

  const code = document.createElement('div');
  code.className = 'text-[11px] font-mono text-rose-300/90 bg-zinc-900/90 border border-zinc-800 p-3 rounded-xl max-w-md w-full mb-6 text-left overflow-auto max-h-36';
  code.textContent = safeMessage;

  const btn = document.createElement('button');
  btn.className = 'px-5 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap';
  btn.textContent = 'Reload Page';
  btn.addEventListener('click', async () => {
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
      }
    } catch (_) {}
    window.location.reload();
  });

  wrapper.appendChild(badge);
  wrapper.appendChild(heading);
  wrapper.appendChild(desc);
  wrapper.appendChild(code);
  wrapper.appendChild(btn);
  target.appendChild(wrapper);
}

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  try {
    if (import.meta.env.PROD) {
      registerSW({
        immediate: true,
        onRegisterError(err) {
          console.warn('[PWA] Service worker registration skipped:', sanitizeClientErrorMessage(err));
        },
      });
    } else {
      navigator.serviceWorker.getRegistrations().then((registrations) => {
        registrations.forEach((reg) => {
          reg.unregister().catch(() => {});
        });
      }).catch(() => {});
    }
  } catch (swErr) {
    console.warn('[PWA] Service worker setup failed:', sanitizeClientErrorMessage(swErr));
  }
}

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error('[GAKS App Crash Caught by ErrorBoundary]:', sanitizeClientErrorMessage(error), errorInfo?.componentStack ? 'stack captured' : '');
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-svh bg-black text-white flex flex-col items-center justify-center p-6 text-center font-sans overflow-x-clip">
          <div className="w-14 h-14 rounded-2xl bg-rose-500/10 border border-rose-500/25 text-rose-400 flex items-center justify-center mb-4 text-sm font-bold shadow-tint-risk">
            ERR
          </div>
          <h1 className="text-lg font-bold mb-2 tracking-tight">Critical Error — View Crashed</h1>
          <p className="text-xs text-zinc-400 max-w-sm mb-4 leading-relaxed">
            An unexpected runtime error prevented this view from loading. Reload to restore your workspace session.
          </p>
          <div className="text-[11px] font-mono text-rose-300/90 bg-zinc-900/90 border border-zinc-800 p-3 rounded-xl max-w-md w-full mb-6 text-left overflow-auto max-h-36">
            {sanitizeClientErrorMessage(this.state.error)}
          </div>
          <button
            onClick={async () => {
              try {
                sessionStorage.clear();
                if ('serviceWorker' in navigator) {
                  const regs = await navigator.serviceWorker.getRegistrations();
                  await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
                }
              } catch (_) {}
              window.location.reload();
            }}
            className="px-5 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold shadow-tint-accent transition-colors cursor-pointer whitespace-nowrap"
          >
            Reload Page
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

const rootElement = document.getElementById('root');
if (rootElement) {
  try {
    ReactDOM.createRoot(rootElement).render(
      <React.StrictMode>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </React.StrictMode>
    );
  } catch (mountErr) {
    console.error('[GAKS App Fatal Mount Error]:', sanitizeClientErrorMessage(mountErr));
    renderFatalFallback(rootElement, mountErr);
  }
}

