FROM node:20-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# Install Java 17 (javac/java), C/C++ (g++/gcc), and Python 3 for zero-external-latency local batch compilation
RUN apt-get update && apt-get install -y --no-install-recommends \
    openjdk-17-jdk-headless \
    g++ \
    gcc \
    python3 \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 3000
CMD ["npm", "start"]
