import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Desk runs on 3001 so Luka's chat UI on 3000 is not displaced.
export default defineConfig({
  plugins: [react()],
  server: { port: 3001 },
});
