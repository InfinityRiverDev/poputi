import { useEffect, useState } from 'react';
import './plane.css';

export type PaperPlaneProps = {
  flying?: boolean;
  loading?: boolean;
  paused?: boolean;
};

/** Decorative only. A loading parent must provide its own status label. */
export default function PaperPlane({ flying = true, loading = false, paused = false }: PaperPlaneProps) {
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.hidden);
  useEffect(() => {
    const update = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  if (!flying && !loading) return null;
  return <span aria-hidden="true" className={`paper-plane ${loading ? 'paper-plane--loading' : 'paper-plane--flying'}${paused || hidden ? ' paper-plane--paused' : ''}`}>
    <svg className="paper-plane__art" viewBox="0 0 184 86" fill="none" focusable="false">
      <path className="paper-plane__trail" d="M3 72c28 8 47-5 43-19-4-15-25-10-21 2 4 13 28 8 53-10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeDasharray="2 6" />
      <g className="paper-plane__fold">
        <path d="m91 37 84-27-31 61-19-24-34-10Z" fill="#fffef5" stroke="#30526a" strokeWidth="1.1" strokeLinejoin="round" />
        <path d="m175 10-50 37 10 9 40-46Z" fill="#c9dfe9" stroke="#30526a" strokeWidth="1.1" strokeLinejoin="round" />
        <path d="m125 47 4 20 6-11" fill="#8eafc3" stroke="#30526a" strokeWidth="1.1" strokeLinejoin="round" />
        <path d="m97 37 67-20" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
      </g>
    </svg>
  </span>;
}
