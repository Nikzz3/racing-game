import { resolve } from "node:path";
import { defineConfig } from "vite";

const root = import.meta.dirname;
const client = resolve(root, "../client");
export default defineConfig({
  root,
  publicDir: resolve(client, "public"),
  cacheDir: resolve(root, "dist/.vite"),
  resolve: {
    // three lives in the client workspace; both sides must share one copy.
    alias: [
      { find: /^three\/addons\//, replacement: `${client}/node_modules/three/examples/jsm/` },
      { find: /^three$/, replacement: `${client}/node_modules/three/build/three.module.js` },
    ],
  },
  server: { fs: { allow: [resolve(root, "..")] }, hmr: false },
  logLevel: "warn",
});
