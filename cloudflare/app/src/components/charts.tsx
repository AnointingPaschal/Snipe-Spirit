import { useId } from 'react';

// Matrix terminal charts — solid neon green (up) / red (down), square corners.

export function Sparkline({ data, width = 320, height = 64 }: { data: number[]; width?: number; height?: number }) {
  const id = useId();
  if (!data || data.length < 2) return null;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const stepX = width / (data.length - 1);
  const pts = data.map((v, i) => `${(i * stepX).toFixed(1)},${(height - 4 - ((v - min) / range) * (height - 8)).toFixed(1)}`).join(' ');
  const up = data[data.length - 1] >= data[0];
  const gid = `matrix-spark-${id}`;
  const area = `${pts} ${width},${height} 0,${height}`;
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={up ? '#00ff41' : '#ff2a2a'} stopOpacity="0.25" />
          <stop offset="100%" stopColor={up ? '#00ff41' : '#ff2a2a'} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={area} fill={`url(#${gid})`} />
      <polyline points={pts} fill="none" stroke={up ? '#00ff41' : '#ff2a2a'} strokeWidth="2" strokeLinejoin="miter" strokeLinecap="square" />
    </svg>
  );
}

export function EquityCurve({ data, height = 120 }: { data: number[]; height?: number }) {
  const id = useId();
  const width = 640;
  if (!data || data.length < 2) {
    return (
      <div className="flex items-center justify-center border border-line bg-black text-xs text-muted" style={{ height }}>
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
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={up ? '#00ff41' : '#ff2a2a'} stopOpacity="0.3" />
          <stop offset="100%" stopColor={up ? '#00ff41' : '#ff2a2a'} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={area} fill={`url(#${gid})`} />
      <polyline points={pts} fill="none" stroke={up ? '#00ff41' : '#ff2a2a'} strokeWidth="2.5" strokeLinejoin="miter" strokeLinecap="square" />
      <rect x={width - 4} y={Number(pts.split(' ').pop()?.split(',')[1] || 0) - 4} width="8" height="8" fill={up ? '#00ff41' : '#ff2a2a'} />
    </svg>
  );
}

export function ProgressBar({ value, tone }: { value: number; tone?: string }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <div className="ds-bar-wrap">
      <div
        className="ds-bar-green"
        style={{
          width: `${v}%`,
          background: tone === 'loss' ? '#ff2a2a' : '#00ff41',
        }}
      />
    </div>
  );
}
