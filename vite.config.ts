/// <reference types="vitest/config" />
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const host = process.env.TAURI_DEV_HOST;

// Markdown 本身与它静态依赖的几个语法必须随编辑器一起就位；其余语言只在代码块用到时才加载。
const eagerGrammars = /@(?:codemirror[/+]lang-markdown|lezer[/+](?:common|highlight|lr|markdown))/;

function isOnDemandGrammar(id: string) {
  if (eagerGrammars.test(id)) return false;
  // legacy-modes 一个包就装着上百种老式语法，漏掉它会让整包被拽进首屏。
  return /@codemirror[/+](?:language-data|legacy-modes|lang-)/.test(id)
    || /@lezer[/+]/.test(id);
}

// 首次加载时编辑器预热早于 Service Worker 接管。从实际产物递归收集静态依赖，
// 只预缓存启动、Markdown 与日历所需资源，按需语言包和绘图工具仍按访问缓存。
function offlineShell(): Plugin {
  return {
    name: "swell-offline-shell",
    apply: "build",
    enforce: "post",
    async writeBundle({ dir }, bundle) {
      if (!dir) return;
      const resources = new Set<string>();
      function collect(file: string) {
        const chunk = bundle[file];
        if (!chunk || resources.has(file)) return;
        resources.add(file);
        if (chunk.type !== "chunk") return;
        for (const dependency of chunk.imports) collect(dependency);
        chunk.viteMetadata?.importedCss.forEach(css => resources.add(css));
        chunk.viteMetadata?.importedAssets.forEach(asset => {
          // 公式字体同时提供三套格式，现代浏览器只需预缓存 woff2。
          if (!/\.(?:ttf|woff)$/.test(asset)) resources.add(asset);
        });
      }
      for (const item of Object.values(bundle)) {
        if (item.type === "chunk" && (item.isEntry || ["markdown-editor", "markdown-preview", "calendar-page"].includes(item.name))) {
          collect(item.fileName);
        }
      }
      const html = await readFile(path.join(dir, "index.html"), "utf8");
      for (const match of Array.from(html.matchAll(/(?:href|src)="\/(assets\/[^"]+)"/g))) resources.add(match[1]);
      const script = await readFile(path.join(__dirname, "public/sw.js"), "utf8");
      const assets = Array.from(resources).sort().map(file => "/" + file);
      const hash = createHash("sha256").update(html).update(script).update(JSON.stringify(assets));
      for (const file of ["manifest.webmanifest", "swell-note.svg"]) hash.update(await readFile(path.join(dir, file)));
      const version = hash.digest("hex").slice(0, 16);
      const manifest = JSON.stringify({ assets, version });
      await writeFile(path.join(dir, "sw.js"), `self.swellShell = ${manifest}\n${script}`);
    },
  };
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), offlineShell()],
  test: {
    // 新版 Node 的全局 localStorage 会遮蔽 jsdom 的独立存储。只在支持该参数的测试进程里关闭。
    execArgv: process.allowedNodeEnvironmentFlags.has("--no-experimental-webstorage") ? ["--no-experimental-webstorage"] : [],
    // Playwright 用例由独立浏览器运行器执行，不能被 Vitest 当作普通 spec 重复收集。
    exclude: ["e2e/**", "**/node_modules/**", "**/dist/**"],
  },
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "./src") },
    ],
  },
  build: {
    rollupOptions: {
      output: {
        // 编辑器、Markdown 渲染与 UI 组件按能力拆包，移动端首次进入目录页无需下载全部编辑依赖。
        manualChunks(id) {
          // Vite 的共享预加载函数不能跟随可选画图包，否则入口会反向静态加载整块画图代码。
          if (id.includes("vite/preload-helper")) return "app-runtime";
          if (!id.includes("node_modules")) return undefined;
          // pnpm 的日历路径带 React peer 后缀，须先独立分包，避免被下方 react 字符匹配拉进首屏。
          if (id.includes("/swell-calendar/")) return "calendar-vendor";
          if (id.includes("@uiw/react-codemirror")) return "editor-react";
          // Excalidraw 是可选官方能力，保持独立 chunk，普通笔记与应用首屏不会下载它。
          if (id.includes("@excalidraw/excalidraw") || id.includes("@excalidraw+excalidraw") || id.includes("lz-string")) return "plugin-excalidraw";
          if (id.includes("@codemirror/view") || id.includes("@codemirror/state")) return "editor-core";
          // 围栏代码块的各语言由 @codemirror/language-data 按需动态加载。把它们一起归进
          // editor-features 会让整票语法在首屏就下载下来（实测该包会从 364kB 涨到 1.4MB），
          // 这里放手交给 Rollup：静态用到的仍并入引用它的 chunk，只被动态引用的各自成包。
          if (isOnDemandGrammar(id)) return undefined;
          if (id.includes("@codemirror/") || id.includes("@lezer/")) return "editor-features";
          if (id.includes("react-markdown") || id.includes("remark-") || id.includes("micromark") || id.includes("mdast-") || id.includes("hast-")) return "markdown-vendor";
          if (id.includes("radix-ui") || id.includes("lucide-react")) return "ui-vendor";
          // 静态 HTML 交付才需要 React 服务端渲染，不能随首屏 react-vendor 预加载。
          if (/react-dom\/(?:server|cjs\/react-dom-server)/.test(id)) return "react-server";
          if (id.includes("react") || id.includes("scheduler")) return "react-vendor";
          return undefined;
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
    proxy: {
      // 本地预览沿用与生产部署一致的路径；生产环境必须由网关实现同源反向代理。
      "/api/webdav": {
        target: "https://dav.jianguoyun.com",
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api\/webdav/, "/dav"),
      },
    },
  },
}));
