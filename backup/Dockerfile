# Same major version as license-db: pg_dump refuses to dump a newer server.
FROM postgres:18-alpine
RUN apk add --no-cache rclone
COPY backup.sh /usr/local/bin/backup
RUN chmod 755 /usr/local/bin/backup
USER postgres
# The base image asks for SIGINT, which a shell in "sleep" ignores.
STOPSIGNAL SIGTERM
ENTRYPOINT ["backup"]
CMD ["loop"]
