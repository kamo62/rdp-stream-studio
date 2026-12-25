FROM oven/bun:1.3.10-debian AS mirror
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc libc6-dev libx11-dev libxcomposite-dev libxdamage-dev libxfixes-dev libxrender-dev
COPY docker/x11-mirror.c /tmp/
RUN gcc -O2 -Wall -Wextra -o /usr/local/bin/x11-mirror /tmp/x11-mirror.c \
    -lXcomposite -lXdamage -lXfixes -lXrender -lX11 -lm

FROM oven/bun:1.3.10-debian

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    freerdp3-x11 \
    libx11-6 libxcomposite1 libxdamage1 libxfixes3 libxrender1 \
    nginx \
    nodejs \
    novnc \
    openbox \
    pulseaudio \
    python3 \
    python3-venv \
    tigervnc-tools \
    tigervnc-viewer \
    x11vnc \
    xvfb \
    websockify \
  && rm -rf /var/lib/apt/lists/*

COPY --from=mirror /usr/local/bin/x11-mirror /usr/local/bin/
WORKDIR /app

COPY package.json bun.lock tsconfig.json eslint.config.js ./
RUN python3 -m venv /opt/yt-dlp \
  && /opt/yt-dlp/bin/pip install --no-cache-dir yt-dlp==2026.3.17 \
  && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp

COPY packages ./packages
COPY apps ./apps
COPY docker/studio.conf /etc/nginx/nginx.conf
COPY --chmod=755 docker/entrypoint.sh /entrypoint.sh
RUN bun install --frozen-lockfile \
  && bun run build

EXPOSE 3000

CMD ["/entrypoint.sh"]
