# The workspace itself: its web page and the agent. Its machines are elsewhere (machine/Dockerfile is what is in those).
FROM node:24-slim
WORKDIR /app
RUN npm install -g pnpm@10.33.4
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY src src
COPY public public
RUN mkdir /data && chown node /data
USER node
ENV DATA_DIR=/data
CMD ["node", "--experimental-strip-types", "src/server.ts"]
