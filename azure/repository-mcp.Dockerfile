ARG BASE
FROM ${BASE} AS runtime
FROM scratch
COPY --from=runtime /usr/local/bin/bun /bin/bun
COPY --from=runtime /lib/x86_64-linux-gnu/libc.so.6 /lib/x86_64-linux-gnu/libpthread.so.0 /lib/x86_64-linux-gnu/libdl.so.2 /lib/x86_64-linux-gnu/libm.so.6 /lib/x86_64-linux-gnu/
COPY --from=runtime /lib64/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2
COPY --from=runtime /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY azure/repository-mcp.mjs /server.mjs
USER 65532:65532
ENTRYPOINT ["/bin/bun","/server.mjs"]
