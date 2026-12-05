import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Desk runs on 3001 so Luka's chat UI on 3000 is not displaced. Both talk to the agent API on 4100.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 3001,
    proxy: { "/api": { target: "http://localhost:4100", changeOrigin: true } },
  },
});
