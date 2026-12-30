FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY schema.sql ./
COPY src/ ./src/
COPY public/ ./public/

EXPOSE 8000
USER node
CMD ["node", "src/app.js"]
