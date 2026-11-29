import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const outputDirectory = fileURLToPath(new URL("../static/ui/", import.meta.url));

export default defineConfig({
  base: "/static/ui/",
  plugins: [react()],
  build: {
    outDir: outputDirectory,
    emptyOutDir: true,
  },
});
