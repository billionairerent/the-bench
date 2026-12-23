FROM node:22-slim
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
RUN mkdir /data && chown node /data
ENV DB_PATH=/data/bench.db PORT=3000
USER node
VOLUME /data
EXPOSE 3000
CMD ["node","server.js"]
