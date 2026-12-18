# The scanner image: the scan engine and the queue worker, on Playwright's image (Chromium and
# its system libraries). The FROM tag below must match the playwright version in package-lock.json
# (the build fails if it does not). Built for arm64 by the scanner stacks (infra/scanner-stack.ts)
# or ahead of time (docs/DEPLOYMENT.md §6).

# Build: bundle the worker and everything it uses into one file, except Playwright.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm install --no-save --ignore-scripts --no-audit --no-fund "esbuild@$(node -p "require('./package-lock.json').packages['node_modules/esbuild'].version")"
COPY tsconfig.json ./
COPY scanner ./scanner
RUN npx esbuild scanner/cloud/scanner-main.ts --bundle --platform=node --format=esm --target=node22 \
      --external:playwright --external:playwright-core --sourcemap --outfile=dist/scanner/main.mjs \
      --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
 && node -p "require('./package-lock.json').packages['node_modules/playwright'].version" > dist/playwright-version

# Run: Playwright's image already has Chromium; add the matching playwright package and the bundle.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright NODE_OPTIONS=--enable-source-maps
COPY --from=build /app/dist/playwright-version ./
RUN test "$(cat playwright-version)" = "1.63.0" || { echo "package-lock.json has playwright $(cat playwright-version): change the FROM tag in scanner.Dockerfile to match"; exit 1; } \
 && echo '{"type":"module","private":true}' > package.json \
 && npm install --no-save --no-package-lock --ignore-scripts --no-audit --no-fund "playwright@$(cat playwright-version)" \
 && npm cache clean --force
COPY kb ./kb
COPY --from=build /app/dist/scanner ./dist/scanner
ARG IMAGE_VERSION=dev
ENV IMAGE_VERSION=${IMAGE_VERSION}
# Not root. pwuser comes with the Playwright image.
USER pwuser
CMD ["node", "dist/scanner/main.mjs"]
