import React, { useState } from 'react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { Download, Smartphone, X, Info, CheckCircle2, Share } from 'lucide-react';

interface PWAInstallButtonProps {
  className?: string;
  variant?: 'header' | 'button' | 'card';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ 
  className = '',
  variant = 'header'
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  // If already running as an installed standalone PWA
  if (isInstalled) {
    if (variant === 'card') {
      return (
        <div className="flex items-center justify-between p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-400" />
            <div>
              <div className="text-xs font-semibold text-white">App Installed</div>
              <div className="text-[11px] text-emerald-400/80">Running in standalone mobile application mode</div>
            </div>
          </div>
        </div>
      );
    }
    return null;
  }

  const handleInstallClick = async () => {
    if (isInstallable) {
      const installed = await install();
      if (!installed) {
        setShowGuide(true);
      }
    } else {
      setShowGuide(true);
    }
  };

  const renderModal = () => (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-md p-4 fade-group animate-fade-in">
      <div className="w-full max-w-sm rounded-2xl bg-zinc-900 border border-zinc-800 p-6 shadow-2xl text-left">
        <div className="flex justify-between items-start mb-4">
          <div className="p-2.5 bg-sky-500/10 border border-sky-500/25 rounded-xl">
            <Smartphone className="w-6 h-6 text-sky-400" />
          </div>
          <button 
            onClick={() => setShowGuide(false)}
            aria-label="Close install instructions"
            className="p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-400 hover:text-white transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        
        <h3 className="text-lg font-bold text-white mb-1.5">Install Gaks AI on Your Device</h3>
        <p className="text-xs text-zinc-400 mb-5 leading-relaxed">
          Install the full standalone app directly to your home screen for instant access, native gestures, and uninterrupted trade monitoring.
        </p>

        {isIOS ? (
          <div className="space-y-3 mb-6 bg-zinc-950/60 p-4 rounded-xl border border-zinc-800/80">
            <div className="text-xs font-semibold text-sky-400 uppercase tracking-wider mb-1">iOS Safari Instructions:</div>
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 w-6 h-6 rounded-full bg-sky-950 text-sky-400 border border-sky-800/60 flex items-center justify-center text-xs font-bold font-mono">1</div>
              <p className="text-xs text-zinc-300">
                Tap the <strong className="text-white inline-flex items-center gap-1">Share <Share className="w-3 h-3 inline" /></strong> button in your Safari bottom toolbar.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 w-6 h-6 rounded-full bg-sky-950 text-sky-400 border border-sky-800/60 flex items-center justify-center text-xs font-bold font-mono">2</div>
              <p className="text-xs text-zinc-300">
                Scroll down and tap <strong className="text-white">Add to Home Screen</strong>.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 w-6 h-6 rounded-full bg-sky-950 text-sky-400 border border-sky-800/60 flex items-center justify-center text-xs font-bold font-mono">3</div>
              <p className="text-xs text-zinc-300">
                Tap <strong className="text-white">Add</strong> in the top right.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3 mb-6 bg-zinc-950/60 p-4 rounded-xl border border-zinc-800/80">
            <div className="text-xs font-semibold text-sky-400 uppercase tracking-wider mb-1">Android & Chrome Instructions:</div>
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 w-6 h-6 rounded-full bg-sky-950 text-sky-400 border border-sky-800/60 flex items-center justify-center text-xs font-bold font-mono">1</div>
              <p className="text-xs text-zinc-300">
                Tap the <strong className="text-white">⋮ menu (three dots)</strong> in the top right corner of Chrome.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 w-6 h-6 rounded-full bg-sky-950 text-sky-400 border border-sky-800/60 flex items-center justify-center text-xs font-bold font-mono">2</div>
              <p className="text-xs text-zinc-300">
                Select <strong className="text-white">Install App</strong> or <strong className="text-white">Add to Home screen</strong>.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 w-6 h-6 rounded-full bg-sky-950 text-sky-400 border border-sky-800/60 flex items-center justify-center text-xs font-bold font-mono">3</div>
              <p className="text-xs text-zinc-300">
                Confirm by tapping <strong className="text-white">Install</strong>.
              </p>
            </div>
          </div>
        )}

        <button
          onClick={() => setShowGuide(false)}
          className="w-full rounded-xl bg-zinc-800 hover:bg-zinc-700 py-2.5 text-xs font-semibold text-white transition-colors cursor-pointer whitespace-nowrap"
        >
          Got It
        </button>
      </div>
    </div>
  );

  // Card Variant (for Settings Tab or full promotional block)
  if (variant === 'card') {
    return (
      <>
        <div className="p-5 sm:p-6 rounded-3xl border border-sky-500/25 bg-eased-surface-accent relative overflow-hidden flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-sky-500/10 border border-sky-500/25 flex items-center justify-center shrink-0">
              <Smartphone className="w-5 h-5 text-sky-400" />
            </div>
            <div className="space-y-1 min-w-0">
              <div className="text-sm font-semibold text-white flex items-center gap-2 flex-wrap">
                <span>Mobile App Installable</span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/30 whitespace-nowrap">PWA</span>
              </div>
              <p className="text-xs text-zinc-400 max-w-sm leading-relaxed">
                Install Gaks AI on your iPhone, iPad, or Android device for quick access, standalone viewport, and instant launching.
              </p>
            </div>
          </div>
          <button
            onClick={handleInstallClick}
            className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-colors shadow-tint-accent shrink-0 cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>Install on Device</span>
          </button>
        </div>
        {showGuide && renderModal()}
      </>
    );
  }

  // Full button variant (for Auth or large CTAs)
  if (variant === 'button') {
    return (
      <>
        <button
          onClick={handleInstallClick}
          className={`flex items-center justify-center gap-2 rounded-xl bg-zinc-900 border border-zinc-800 hover:border-sky-500/40 px-4 py-2 text-xs font-medium text-zinc-200 hover:text-white transition-colors whitespace-nowrap ${className}`}
        >
          <Smartphone className="w-3.5 h-3.5 text-sky-400 shrink-0" />
          <span>Install Mobile App</span>
        </button>
        {showGuide && renderModal()}
      </>
    );
  }

  // Default Header Variant (compact)
  return (
    <>
      <button
        onClick={handleInstallClick}
        className={`flex items-center gap-1.5 rounded-xl border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-600 dark:text-sky-300 hover:text-sky-700 dark:hover:text-sky-200 transition-colors cursor-pointer whitespace-nowrap ${className}`}
        title="Install Gaks AI as a mobile app"
      >
        <Download className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400 shrink-0" />
        <span className="hidden sm:inline">Install App</span>
      </button>
      {showGuide && renderModal()}
    </>
  );
};
