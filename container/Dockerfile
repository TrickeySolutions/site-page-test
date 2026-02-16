FROM node:alpine

# Install FFmpeg and fonts for text overlays
RUN sed -i 's|https://|http://|g' /etc/apk/repositories && apk update && apk add --no-cache ffmpeg ttf-dejavu fontconfig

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

