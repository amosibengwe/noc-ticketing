# NOC Desk - centralized NOC ticketing platform
# Node.js backend (Express + SQLite) serving the GUI and the REST API.
FROM node:24-slim

WORKDIR /app

# Dependencies first for better layer caching
COPY backend/package*.json ./backend/
RUN cd backend && npm install --omit=dev --no-audit --no-fund

# Backend code + the GUI it serves
COPY backend ./backend
COPY index.html styles.css app.js theme-init.js mobile-config.js logo-globe.png ./

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    NOC_DATA_DIR=/data

# SQLite database, secret key and setup tokens live on this volume
VOLUME ["/data"]

EXPOSE 8080

CMD ["node", "backend/server.js"]
