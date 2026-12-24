import fs from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv } from "vite";

const packageJson = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

function normalizedModuleId(id: string) {
  return id.replace(/\\/g, "/");
}

function manualChunkForOrfModule(id: string) {
  const moduleId = normalizedModuleId(id);

  if (
    moduleId.includes("/node_modules/@tiptap/") ||
    moduleId.includes("/node_modules/prosemirror-") ||
    moduleId.includes("/node_modules/orderedmap/") ||
    moduleId.includes("/node_modules/rope-sequence/") ||
    moduleId.includes("/node_modules/w3c-keyname/")
  ) {
    return "vendor-tiptap";
  }

  if (
    moduleId.includes("/src/features/rich-text/OrfRichTextEditor.tsx") ||
    moduleId.includes("/src/features/rich-text/orfRichTextExtensions.ts")
  ) {
    return "orf-rich-text-editor";
  }

  if (
    moduleId.includes("/src/features/rich-text/OrfRichTextMarkdownViewer.tsx") ||
    moduleId.includes("/src/features/rich-text/orfRichTextMarkdown.ts") ||
    moduleId.includes("/packages/rich-text/src/")
  ) {
    return "orf-rich-text-markdown";
  }

  return undefined;
}

function publicFrontendHost(env: Record<string, string>) {
  const candidate = env.ORF_APP_URL || env.ORF_DUCKDNS_DOMAIN || env.ORF_WEB_DOMAIN || "";
  if (!candidate) return null;
  try {
    return new URL(candidate.startsWith("http") ? candidate : `https://${candidate}`).hostname;
  } catch {
    return null;
  }
}

function isPrivateSettingsRequest(requestUrl: string | undefined) {
  if (!requestUrl) return false;
  try {
    const pathname = decodeURIComponent(new URL(requestUrl, "http://orf.local").pathname);
    return /^\/settings\/(?:users|system|user)(?:\/|$)/.test(pathname);
  } catch {
    return true;
  }
}

function privateSettingsStaticGuard() {
  const middleware = (request: { url?: string }, response: { statusCode: number; end: (body?: string) => void }, next: () => void) => {
    if (!isPrivateSettingsRequest(request.url)) {
      next();
      return;
    }
    response.statusCode = 404;
    response.end("Not Found");
  };

  return {
    name: "orf-private-settings-static-guard",
    configureServer(server: { middlewares: { use: (handler: typeof middleware) => void } }) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server: { middlewares: { use: (handler: typeof middleware) => void } }) {
      server.middlewares.use(middleware);
    },
  };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function discoverWorkspacePackageAliases(rootUrl: URL, workspaceDirectories: readonly string[]) {
  const aliases: Array<{ find: RegExp; replacement: string }> = [];

  for (const workspaceDirectory of workspaceDirectories) {
    const directoryUrl = new URL(`./${workspaceDirectory}/`, rootUrl);
    const directoryPath = fileURLToPath(directoryUrl);
    if (!fs.existsSync(directoryPath)) continue;

    for (const entry of fs.readdirSync(directoryPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const packageRootUrl = new URL(`./${entry.name}/`, directoryUrl);
      const packageJsonPath = fileURLToPath(new URL("./package.json", packageRootUrl));
      if (!fs.existsSync(packageJsonPath)) continue;

      const manifest = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
        exports?: Record<string, string>;
        name?: string;
      };
      if (!manifest.name || !manifest.exports) continue;

      for (const [subpath, target] of Object.entries(manifest.exports)) {
        if (typeof target !== "string") continue;
        const publicSubpath = subpath === "." ? "" : `/${subpath.replace(/^\.\//, "")}`;
        aliases.push({
          find: new RegExp(`^${escapeRegExp(`${manifest.name}${publicSubpath}`)}$`),
          replacement: fileURLToPath(new URL(target, packageRootUrl)),
        });
      }
    }
  }

  return aliases;
}

const workspacePackageAliases = discoverWorkspacePackageAliases(
  new URL("./", import.meta.url),
  ["packages", "modules"],
);

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const allowedHost = publicFrontendHost(env);
  return {
    publicDir: false,
    build: {
      emptyOutDir: true,
      manifest: ".vite/manifest.json",
      rollupOptions: {
        output: {
          manualChunks: manualChunkForOrfModule,
        },
      },
    },
    plugins: [privateSettingsStaticGuard(), tailwindcss()],
    define: {
      __ORF_CLIENT_VERSION__: JSON.stringify(packageJson.version),
    },
    resolve: {
      alias: workspacePackageAliases,
    },
    server: {
      allowedHosts: allowedHost ? [allowedHost] : [],
      proxy: {
        "/api": "http://127.0.0.1:8787",
        "/health": "http://127.0.0.1:8787",
        "/settings/backgrounds": "http://127.0.0.1:8787",
      },
      watch: {
        ignored: [
          "**/.artifacts/**",
          "**/.orf/**",
          "**/android/**",
          "**/dist/**",
          "**/ios/**",
          "**/public/settings/**",
        ],
      },
    },
  };
});
