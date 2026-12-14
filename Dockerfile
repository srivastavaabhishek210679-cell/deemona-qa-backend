# Deemona QA backend with the browser it needs (Playwright's image already has Chrome's libraries).
FROM mcr.microsoft.com/playwright:v1.66.0-noble
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NODE_ENV=production \
    QA_HOST=0.0.0.0 \
    QA_NO_SANDBOX=1 \
    QA_TRUST_PROXY=1 \
    QA_DATA_DIR=/data
EXPOSE 10000
CMD ["npm", "start"]
