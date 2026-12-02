/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Snipe Spirit palette: black + white + Binance yellow ONLY as accent.
        ink: '#0B0E11',
        panel: '#1E2329',
        panel2: '#2B3139',
        line: '#2B3139',
        binance: '#F0B90B',
        binanceDark: '#C99400',
        paper: '#FFFFFF',
        mist: '#F5F5F5',
        muted: '#848E9C',
        mutedDark: '#5E6673',
        loss: '#F6465D',
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(0,0,0,0.35), 0 8px 24px rgba(0,0,0,0.35)',
        lift: '0 4px 8px rgba(0,0,0,0.4), 0 16px 32px rgba(0,0,0,0.45)',
        nav: '0 8px 32px rgba(0,0,0,0.6)',
      },
      keyframes: {
        fadeUp: { from: { opacity: 0, transform: 'translateY(10px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
        slideUp: { from: { opacity: 0, transform: 'translateY(40px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
        pulseDot: { '0%,100%': { opacity: 1 }, '50%': { opacity: 0.3 } },
      },
      animation: {
        fadeUp: 'fadeUp .3s ease both',
        slideUp: 'slideUp .28s ease both',
        pulseDot: 'pulseDot 1.6s ease-in-out infinite',
      },
    },
  },
  plugins: [],
}
