FROM node:24-trixie
# node:24 rather than oven/bun, because oven/bun's `node` is Bun, and `node --check` would then run
# extension/background.js instead of only parsing it.
RUN npm install -g bun@1.4
RUN apt-get update -qq \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    bash ca-certificates chromium git xvfb \
  && rm -rf /var/lib/apt/lists/*
ENV CHROME_BIN=/usr/bin/chromium
