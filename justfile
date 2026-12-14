set shell := ["bash", "-euo", "pipefail", "-c"]

# List available recipes
default:
    @just --list

# Run crypto test suite with Bun
test:
    bun test --timeout 60000

# Run crypto test suite with Node
test-node:
    node --test

# Remove production build directory
clean:
    bun -e "import { rmSync } from 'node:fs'; rmSync('dist', { recursive: true, force: true });"

# Build and minify static production bundle into dist/
build: clean
    bun build ./index.html --outdir dist --minify
    bun build ./js/crypto-worker.js --outdir dist --minify
    cp _headers favicon.ico dist/
    bunx html-minifier-terser \
        --collapse-whitespace \
        --remove-comments \
        --remove-redundant-attributes \
        --remove-script-type-attributes \
        --use-short-doctype \
        -o dist/index.html dist/index.html

# Serve unbuilt source files directly from repo root (zero-build dev)
serve port="8080":
    @bun -e ' \
      import { resolve } from "node:path"; \
      const root = resolve("."); \
      const server = Bun.serve({ \
        port: Number("{{port}}"), \
        async fetch(req) { \
          const url = new URL(req.url); \
          const rel = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname); \
          const full = resolve(root, "." + rel); \
          if (!full.startsWith(root + "/")) return new Response("Forbidden", { status: 403 }); \
          const file = Bun.file(full); \
          if (!(await file.exists())) return new Response("Not Found", { status: 404 }); \
          return new Response(file); \
        } \
      }); \
      console.log(`Serving ${root} at ${server.url}`); \
    '

# Build and preview minified dist/ locally
preview port="8080": build
    @bun -e ' \
      import { resolve } from "node:path"; \
      const root = resolve("dist"); \
      const server = Bun.serve({ \
        port: Number("{{port}}"), \
        async fetch(req) { \
          const url = new URL(req.url); \
          const rel = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname); \
          const full = resolve(root, "." + rel); \
          if (!full.startsWith(root + "/")) return new Response("Forbidden", { status: 403 }); \
          const file = Bun.file(full); \
          if (!(await file.exists())) return new Response("Not Found", { status: 404 }); \
          return new Response(file); \
        } \
      }); \
      console.log(`Previewing ${root} at ${server.url}`); \
    '

# Test, build, and deploy dist/ to Cloudflare Pages
deploy project="catbin": test build
    bunx wrangler pages deploy dist --project-name={{project}}
