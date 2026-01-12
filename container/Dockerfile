FROM node:alpine

# Install FFmpeg
RUN apk add --no-cache ffmpeg

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy application code
COPY index.js .

# Expose port
EXPOSE 8080

# Start the application
CMD ["node", "index.js"]

