# What is in every machine: Node, the small server, and the program that tries a page. No E2B, sandbar or virtax.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY *.mjs ./
RUN chmod 777 /app
