import type { TrafficMode } from '@agentpwa/hub/api';

export type Preference = 'auto' | TrafficMode;
export const preferenceKey = 'agentpwa.traffic';
export function preference(value?: string | null): Preference {
  if (value === undefined) {
    if (typeof window === 'undefined') return 'auto';
    try { value = localStorage.getItem(preferenceKey); } catch { return 'auto'; }
  }
  return value === 'normal' || value === 'saver' || value === 'ultra' ? value : 'auto';
}

let current: TrafficMode = 'normal';
export const effectiveMode = () => current;
export function setEffectiveMode(mode: TrafficMode) { current = mode; }
export const historyPage = () => current === 'ultra' ? 50 : current === 'saver' ? 100 : 500;
export const previewQuery = () => current === 'normal' ? '' : '&preview=1';

// このタブだけのカウンター。URL や通信内容は保存・送信しない。
const bytes = { wsIn: 0, wsOut: 0, httpIn: 0, httpOut: 0 };
export const traffic = () => ({ ...bytes });
export function resetTraffic() {
  bytes.wsIn = bytes.wsOut = bytes.httpIn = bytes.httpOut = 0;
}
const encoder = new TextEncoder();
export function countBytes(key: keyof typeof bytes, data: string | number) {
  bytes[key] += typeof data === 'number' ? data : encoder.encode(data).length;
}
export let observesHttp = false;
if (typeof window !== 'undefined' && typeof PerformanceObserver !== 'undefined') {
  try {
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
        if (entry.name.startsWith(location.origin + '/') && entry.encodedBodySize > 0) {
          countBytes('httpIn', entry.encodedBodySize);
        }
      }
    });
    observer.observe({ type: 'resource', buffered: true });
    observesHttp = true;
  } catch { /* Resource Timing 非対応のブラウザ */ }
}
