FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY *.ts ./
ENV NODE_ENV=production
CMD ["node", "main.ts"]
