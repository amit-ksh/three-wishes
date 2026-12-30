# What is in every machine: a small Linux workspace with Node, Python, git and a browser, and the program that serves it.
# Nothing of E2B, sandbar or virtax is in it.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates chromium curl file fonts-noto-cjk fonts-noto-color-emoji fonts-noto-core git jq libatomic1 make poppler-utils procps python3 python3-pil python3-pip python3-venv ripgrep sqlite3 sudo unzip xz-utils zip \
 && rm -rf /var/lib/apt/lists/* \
 && echo 'ALL ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/everybody
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY *.mjs ./
RUN chmod 755 browse.mjs && ln -s /app/browse.mjs /usr/local/bin/browse && mkdir -p /work && chmod 777 /app /work
WORKDIR /work
CMD ["node", "/app/server.mjs"]
