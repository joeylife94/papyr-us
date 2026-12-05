# Use the official Node.js 22 Alpine image to minimize the frozen v1.0 runtime OS surface.
FROM node:22-alpine

# Apply available Alpine security updates before installing application dependencies.
# GAP-007 runtime evidence on the Debian slim candidate still showed 22 HIGH/CRITICAL OS findings.
RUN apk upgrade --no-cache

# Set working directory
WORKDIR /app

# Git hooks are for contributors' clones; the image has no .git for husky to install into.
ENV HUSKY=0

# Copy package files
COPY package.json package-lock.json ./

# Install exactly what package-lock.json pins (including dev dependencies for the build).
# npm ci fails instead of silently resolving new versions when package.json and the lockfile
# disagree, so every image build installs the same dependency tree as CI.
RUN npm ci --legacy-peer-deps

# Copy source code
COPY . .

# Build the application
RUN npm run build

# Remove build/test-only dependencies and the package-manager toolchain from the runtime image.
# The application starts with node directly, so npm/npx are not runtime requirements.
RUN npm prune --omit=dev --legacy-peer-deps \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx

# Build identity reported by /version and /health (docker-compose.yml passes these through).
ARG APP_VERSION=local
ARG GIT_REVISION=unknown

ENV PORT=5001 \
    APP_VERSION=${APP_VERSION} \
    GIT_REVISION=${GIT_REVISION}

# Expose port
EXPOSE 5001

# Start the built application without retaining npm in the runtime image.
CMD ["node", "dist/server/index.js"]
