import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ command }) => {
  // The Worker URL is baked into the bundle at build time via VITE_API_URL.
  // A build without it ships an app that shows "WORKER API URL IS NOT
  // CONFIGURED" with blank Home/Sniper/Settings tabs — fail loudly here
  // instead of silently shipping that. (Dev server is unaffected.)
  if (command === 'build' && !process.env.VITE_API_URL) {
    throw new Error(
      'VITE_API_URL is not set — build with: VITE_API_URL=https://snipe-spirit-api.ozoemenapaschal09.workers.dev npm run build'
    );
  }
  return {
    plugins: [react()],
    server: { port: 5173 },
    preview: { port: 4173, host: '127.0.0.1' },
  };
})
