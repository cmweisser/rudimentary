// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "ui",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../dist/ui", emptyOutDir: true },
  // RUDIMENTARY_URL points the dev server at an instance on another address.
  server: { proxy: { "/api": process.env["RUDIMENTARY_URL"] ?? "http://127.0.0.1:7317" } },
});
