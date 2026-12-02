/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Original Snipe Spirit Matrix terminal palette (March 2026).
        matrix: '#00ff41',
        green: '#00ff41',
        yellow: '#ffea00',
        red: '#ff2a2a',
        blue: '#00aaff',
        panel: '#050a05',
        panelhead: '#0a140a',
        line: '#004411',
        main: '#b3ffc2',
        muted: '#4d9961',
        ink: '#000000',
      },
      fontFamily: {
        mono: ["'Share Tech Mono'", 'monospace'],
        sans: ["'Share Tech Mono'", 'monospace'],
      },
      boxShadow: {
        card: 'none',
        lift: 'none',
        nav: 'none',
        glow: '0 0 10px rgba(0,255,65,0.15)',
      },
      keyframes: {
        fadeUp: { from: { opacity: 0, transform: 'translateY(10px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
        slideUp: { from: { opacity: 0, transform: 'translateY(40px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
        pulseDot: { '0%,100%': { opacity: 1 }, '50%': { opacity: 0.3 } },
        shimmer: { from: { backgroundPosition: '200% 0' }, to: { backgroundPosition: '-200% 0' } },
      },
      animation: {
        fadeUp: 'fadeUp .3s ease both',
        slideUp: 'slideUp .28s ease both',
        pulseDot: 'pulseDot 1.6s ease-in-out infinite',
        shimmer: 'shimmer 1.6s linear infinite',
      },
    },
  },
  plugins: [],
}
