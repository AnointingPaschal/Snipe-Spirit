import { useId } from 'react';

const GRADIENT_ID = 'auroraSpark';

export function Sparkline({ data, width = 320, height = 64 }: { data: number[]; width?: number; height?: number }) {
  const id = useId();
  if (!data || data.length < 2) return null;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const stepX = width / (data.length - 1);
  const pts = data.map((v, i) => `${(i * stepX).toFixed(1)},${(height - 4 - ((v - min) / range) * (height - 8)).toFixed(1)}`).join(' ');
  const up = data[data.length - 1] >= data[0];
  const gid = `${GRADIENT_ID}-${id}`;
  const area = `${pts} ${width},${height} 0,${height}`;
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#7C6CFF" />
          <stop offset="100%" stopColor="#22D3EE" />
        </linearGradient>
        <linearGradient id={`${gid}-fill`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={up ? '#7C6CFF' : '#FB7185'} stopOpacity="0.35" />
          <stop offset="100%" stopColor={up ? '#7C6CFF' : '#FB7185'} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={area} fill={`url(#${gid}-fill)`} />
      <polyline points={pts} fill="none" stroke={up ? `url(#${gid})` : '#FB7185'} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function EquityCurve({ data, height = 120 }: { data: number[]; height?: number }) {
  const id = useId();
  const width = 640;
  if (!data || data.length < 2) {
    return (
      <div className="flex items-center justify-center rounded-2xl bg-white/[0.03] text-xs text-muted" style={{ height }}>
        Not enough closed trades yet — the equity curve grows as trades close.
      </div>
    );
  }
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const stepX = width / (data.length - 1);
  const pts = data.map((v, i) => `${(i * stepX).toFixed(1)},${(height - 10 - ((v - min) / range) * (height - 20)).toFixed(1)}`).join(' ');
  const up = data[data.length - 1] >= data[0];
  const gid = `equity-${id}`;
  const area = `${pts} ${width},${height} 0,${height}`;
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#7C6CFF" />
          <stop offset="100%" stopColor="#22D3EE" />
        </linearGradient>
        <linearGradient id={`${gid}-fill`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#7C6CFF" stopOpacity="0.4" />
          <stop offset="100%" stopColor="#22D3EE" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <polygon points={area} fill={up ? `url(#${gid}-fill)` : 'rgba(251,113,133,0.12)'} />
      <polyline points={pts} fill="none" stroke={up ? `url(#${gid})` : '#FB7185'} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={width} cy={Number(pts.split(' ').pop()?.split(',')[1] || 0)} r="4" fill="#22D3EE" />
    </svg>
  );
}

export function ProgressBar({ value, tone }: { value: number; tone?: string }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
      <div
        className="h-full rounded-full transition-all"
        style={{
          width: `${v}%`,
          background: tone === 'loss' ? 'linear-gradient(90deg,#FB7185,#F43F5E)' : 'linear-gradient(90deg,#7C6CFF,#22D3EE)',
        }}
      />
    </div>
  );
}
