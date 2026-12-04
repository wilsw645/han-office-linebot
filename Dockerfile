FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js quotes.json ./
EXPOSE 3001
CMD ["node", "server.js"]
