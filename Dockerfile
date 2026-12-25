FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js trace-worker.js ./
COPY src ./src
COPY public ./public
ENV PORT=8080
EXPOSE 8080
CMD ["node", "--experimental-sqlite", "server.js"]
