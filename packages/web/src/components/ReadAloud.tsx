import { t } from '../lib/lang.ts';
import { useEffect, useRef, useState } from 'react';

// ブラウザの読み上げはページで一つ。他の回答の読み上げと重ねない。
let stopCurrent: (() => void) | undefined;

export function ReadAloud({ text }: { text: string }) {
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const cancel = useRef<() => void>(undefined);
  useEffect(() => () => cancel.current?.(), [text]);
  if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined' || !text.trim()) return null;
  function toggle() {
    if (playing) { cancel.current?.(); return; }
    stopCurrent?.();
    setFailed(false);
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = document.documentElement.lang || navigator.language;
    const finish = () => {
      if (stopCurrent !== stop) return;
      stopCurrent = cancel.current = undefined;
      setPlaying(false);
    };
    const stop = () => { finish(); speechSynthesis.cancel(); };
    stopCurrent = cancel.current = stop;
    utterance.onend = finish;
    utterance.onerror = () => { if (stopCurrent === stop) { finish(); setFailed(true); } };
    setPlaying(true);
    try { speechSynthesis.speak(utterance); } catch { finish(); setFailed(true); }
  }
  return <>
    <button className="btn btn-ghost tap-44" onClick={toggle} aria-pressed={playing}>{playing ? t('読み上げを停止', 'Stop reading') : t('読み上げ', 'Read aloud')}</button>
    {failed && <span role="status">{t('この環境では読み上げられません', 'Unable to read aloud on this device')}</span>}
  </>;
}
