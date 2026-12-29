FROM node:22.22.0-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      bash python3 python3-pip git coreutils ca-certificates \
    && python3 -m pip install --no-cache-dir --break-system-packages \
      python-pptx pillow reportlab openpyxl python-docx pypdf \
    && rm -rf /var/lib/apt/lists/* /root/.cache/pip \
    && mkdir -p /opt/hypercode /workspace \
    && chown 1000:1000 /workspace

COPY files.py /opt/hypercode/files.py
RUN chmod 0555 /opt/hypercode/files.py

ENV HOME=/workspace LANG=C.UTF-8
WORKDIR /workspace
USER 1000:1000
VOLUME ["/workspace"]
ENTRYPOINT ["/usr/bin/sleep"]
CMD ["infinity"]
