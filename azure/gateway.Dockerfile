FROM ghcr.io/berriai/litellm@sha256:4e6e68d08049dc4efcff6bece25ac0110f5a53bba3a265687eaa5c26473d05e7
ENV LITELLM_LOCAL_MODEL_COST_MAP=True HOME=/tmp PGSSLROOTCERT=/etc/ssl/certs/ca-certificates.crt PATH="/app/.venv/bin:$PATH"
WORKDIR /srv
COPY azure/gateway.py .
USER 65532:65532
ENTRYPOINT ["/app/.venv/bin/python","-B","gateway.py"]
