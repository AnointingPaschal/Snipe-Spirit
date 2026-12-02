/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Aurora — deep space navy/indigo, violet → cyan gradient. No yellow.
        abyss: '#070B1A',
        ink: '#0B1130',
        panel: '#101838',
        panel2: '#18224A',
        glass: 'rgba(255,255,255,0.06)',
        line: 'rgba(255,255,255,0.09)',
        violet: '#7C6CFF',
        violetDeep: '#5B4BDB',
        cyan: '#22D3EE',
        mint: '#34D399',
        rose: '#FB7185',
        loss: '#FB7185',
        paper: '#FFFFFF',
        mist: '#EEF1FF',
        muted: '#8B93B8',
        mutedDark: '#5E6673',
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(2,6,23,0.5), 0 10px 30px rgba(2,6,23,0.45)',
        lift: '0 8px 16px rgba(2,6,23,0.5), 0 24px 48px rgba(2,6,23,0.5)',
        nav: '0 10px 40px rgba(2,6,23,0.7)',
        glow: '0 0 24px rgba(124,108,255,0.45)',
      },
      keyframes: {
        fadeUp: { from: { opacity: 0, transform: 'translateY(10px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
        slideUp: { from: { opacity: 0, transform: 'translateY(40px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
        pulseDot: { '0%,100%': { opacity: 1 }, '50%': { opacity: 0.3 } },
        shimmer: { from: { backgroundPosition: '200% 0' }, to: { backgroundPosition: '-200% 0' } },
        floaty: { '0%,100%': { transform: 'translateY(0)' }, '50%': { transform: 'translateY(-6px)' } },
      },
      animation: {
        fadeUp: 'fadeUp .3s ease both',
        slideUp: 'slideUp .28s ease both',
        pulseDot: 'pulseDot 1.6s ease-in-out infinite',
        shimmer: 'shimmer 1.6s linear infinite',
        floaty: 'floaty 5s ease-in-out infinite',
      },
    },
  },
  plugins: [],
}
