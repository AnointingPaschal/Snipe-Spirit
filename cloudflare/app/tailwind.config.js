/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Light, clean, professional palette. One calm accent (blue);
        // green = gains/buy, red = losses/sell, amber = warnings only.
        green: '#16A34A',
        yellow: '#D97706',
        red: '#DC2626',
        blue: '#2563EB',
        navy: '#142B4A', // Stelix-style primary — active tab pill, wallet accents.
        panel: '#F1F5F9',
        panelhead: '#F8FAFC',
        line: '#E5E7EB',
        main: '#0F172A',
        muted: '#64748B',
        ink: '#0F172A',
        surface: '#F8FAFC',
      },
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(15, 23, 42, 0.06), 0 1px 3px rgba(15, 23, 42, 0.08)',
        lift: '0 4px 12px rgba(15, 23, 42, 0.10)',
        nav: '0 1px 2px rgba(15, 23, 42, 0.06)',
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
