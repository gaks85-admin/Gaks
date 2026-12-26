import React, { useEffect, useState } from 'react';
import { WifiOff, AlertCircle } from 'lucide-react';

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

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div role="alert" className="fixed bottom-24 left-1/2 -translate-x-1/2 z-[60] w-[90%] max-w-sm fade-group animate-toast-enter">
      <div className="flex items-center gap-3 rounded-2xl bg-amber-500 p-4 shadow-tint-caution text-zinc-950">
        <div className="p-2 bg-black/10 rounded-lg shrink-0">
          <WifiOff className="w-5 h-5" />
        </div>
        <div className="flex-1 min-w-0">
          <h4 className="text-sm font-bold">Warning: You Are Offline</h4>
          <p className="text-xs font-medium text-zinc-900/90">Using cached data. Live signals are paused until reconnected.</p>
        </div>
        <AlertCircle className="w-4 h-4 opacity-70 shrink-0" />
      </div>
    </div>
  );
};
