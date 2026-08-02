FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY server.js .
EXPOSE 3000

# Proper signal handling in Docker
USER node
STOPSIGNAL SIGTERM
CMD ["node", "--max-semi-space-size=64", "--max-old-space-size=256", "server.js"]
