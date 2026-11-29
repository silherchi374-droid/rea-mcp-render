# REA MCP server on Render's free tier.
# Node 24 (REA requires Node ^22.23.4 || ^24.22.1 || >=26.12.1),
# full JDK 17 (REA Android analysis needs a JDK, not just a JRE),
# JADX headless MCP 0.7.1 + Apktool 3.0.3 for APK analysis.
# See README.md and VERIFICATION.md for the sources of every pinned version.

FROM node:24-bookworm-slim

# ---- Full JDK 17, copied from the Temurin image (multi-stage, no apt repo) ----
COPY --from=eclipse-temurin:17-jdk /opt/java/openjdk /opt/java/openjdk
ENV JAVA_HOME=/opt/java/openjdk
ENV PATH=/opt/java/openjdk/bin:$PATH
# Cap every JVM heap at 256 MB: Render free has 512 MB RAM total, and the
# container also runs Node + REA. (REA launches the JADX java process
# itself, so JAVA_TOOL_OPTIONS is the only way to cap it.)
ENV JAVA_TOOL_OPTIONS=-Xmx256m

# procps: REA needs a procps-compatible `ps` on Linux.
# curl: downloads below. ca-certificates: HTTPS verification.
RUN apt-get update \
  && apt-get install -y --no-install-recommends procps curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# ---- JADX headless MCP engine (REA Android guide, pinned SHA-256) ----
# https://github.com/morluto/rea/blob/main/docs/guides/android/android-analysis.md
# DO NOT "upgrade" to 0.8.0: REA 6.10.1 hard-rejects it
# ("Expected engine 0.7.1; JAR reported 0.8.0"). 0.7.1 is the version
# REA 6.10.1 accepts (verified locally 2026-11-29).
ENV REA_JADX_MCP_JAR=/opt/rea-android/jadx-headless-mcp-0.7.1-all.jar
RUN mkdir -p /opt/rea-android \
  && curl -fL -o /opt/rea-android/jadx-headless-mcp-0.7.1-all.jar \
       https://github.com/1013503897/jadx-headless-mcp/releases/download/v0.7.1/jadx-headless-mcp-0.7.1-all.jar \
  && echo '6e5eacf500b64292bfb73c49797c1958f6ee44646e43e868039ae7feb573ff75  /opt/rea-android/jadx-headless-mcp-0.7.1-all.jar' | sha256sum -c -

# ---- Apktool 3.0.3 (Android resource decoding, pinned SHA-256) ----
# https://apktool.org/blog/apktool-3.0.3
# Own tiny wrapper instead of upstream's: upstream's wrapper hardcodes
# -Xmx1024M, which does not fit Render free's 512 MB RAM.
ENV REA_APKTOOL_COMMAND=/usr/local/bin/apktool
RUN mkdir -p /usr/local/share/apktool \
  && curl -fL -o /usr/local/share/apktool/apktool_3.0.3.jar \
       https://github.com/iBotPeaches/Apktool/releases/download/v3.0.3/apktool_3.0.3.jar \
  && echo 'dbf930b076c6b9be08d57c449cacefc3bdd6b71ebd59b3066fc0e1f5b14f9423  /usr/local/share/apktool/apktool_3.0.3.jar' | sha256sum -c - \
  && printf '%s\n' '#!/bin/sh' 'exec java -Xmx256m -Dfile.encoding=utf-8 -jar /usr/local/share/apktool/apktool_3.0.3.jar "$@"' > /usr/local/bin/apktool \
  && chmod +x /usr/local/bin/apktool

# ---- Proxy app ----
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server

# REA itself, installed once at build time so container startup is fast.
# Pinned to the version verified on 2026-11-28 (npm rea-agents@latest then).
# To bump: change the version, rebuild, and re-check `rea mcp --help`.
RUN npm install -g rea-agents@6.10.1

ENV NODE_ENV=production
ENV UPLOAD_DIR=/app/uploads
RUN mkdir -p /app/uploads

# Render injects $PORT; the proxy listens on it (see server/proxy.js).
CMD ["node", "server/proxy.js"]
