// Light-theme charts — calm blue/green/red lines, flat low-opacity area
// fills (no gradients), rounded line caps. All data comes from the Worker.

const UP = '#16A34A';
const DOWN = '#DC2626';

export function Sparkline({ data, width = 320, height = 64 }: { data: number[]; width?: number; height?: number }) {
  if (!data || data.length < 2) return null;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const stepX = width / (data.length - 1);
  const pts = data.map((v, i) => `${(i * stepX).toFixed(1)},${(height - 4 - ((v - min) / range) * (height - 8)).toFixed(1)}`).join(' ');
  const up = data[data.length - 1] >= data[0];
  const color = up ? UP : DOWN;
  const area = `${pts} ${width},${height} 0,${height}`;
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
      <polygon points={area} fill={color} fillOpacity="0.08" />
      <polyline points={pts} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function EquityCurve({ data, height = 120 }: { data: number[]; height?: number }) {
  const width = 640;
  if (!data || data.length < 2) {
    return (
      <div className="flex items-center justify-center rounded-lg border border-line bg-surface text-xs text-muted" style={{ height }}>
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
  const color = up ? UP : DOWN;
  const area = `${pts} ${width},${height} 0,${height}`;
  const last = pts.split(' ').pop()?.split(',') || ['0', '0'];
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
      <polygon points={area} fill={color} fillOpacity="0.08" />
      <polyline points={pts} fill="none" stroke={color} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={Number(last[0])} cy={Number(last[1])} r="4" fill={color} />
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
          background: tone === 'loss' ? DOWN : UP,
        }}
      />
    </div>
  );
}
