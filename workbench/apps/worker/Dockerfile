FROM mcr.microsoft.com/playwright:v1.62.1-noble
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir /data && chown pwuser:pwuser /data /app
COPY --chown=pwuser:pwuser src ./src
COPY --chown=pwuser:pwuser entrypoint.sh ./entrypoint.sh
RUN chmod +x entrypoint.sh
USER pwuser
ENV NODE_ENV=production WORKER_DATA_DIR=/data WORKER_HOST=0.0.0.0 WORKER_HEADLESS=true
EXPOSE 8790
CMD ["sh", "entrypoint.sh"]
