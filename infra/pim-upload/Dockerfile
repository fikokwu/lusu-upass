FROM node:20-slim

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY index.js ./

# Never run the upload as root: it holds Transit's SFTP credentials.
USER node

CMD ["node", "index.js"]
