# Recipe for the app's image: Node 22 on Alpine Linux (small: about 60 MB).
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

# Dependencies first: this layer is cached and only rebuilt when package*.json change.
COPY package*.json ./
RUN npm ci --omit=dev

# Then the code. --chown + chmod: the app runs as the unprivileged "node" user, so make
# sure it can read every file no matter what permissions they had on the build machine.
COPY --chown=node:node . .
RUN chmod -R a+rX /app

# Never run as root inside the container.
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s CMD wget -qO- http://localhost:3000/healthz || exit 1
CMD ["node", "src/server.js"]
