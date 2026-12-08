import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development the API runs under `wrangler dev` on :8787.
const api = "http://localhost:8787";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": { target: api, ws: true }, "/e": api, "/hooks": api, "/mcp": api, "/health": api },
  },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
});
