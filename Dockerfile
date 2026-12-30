FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build && npm prune --omit=dev --ignore-scripts
ENV NODE_ENV=production
USER node
# Worker: run the same image with "npm run start:worker"
CMD ["npm","run","start:api"]
