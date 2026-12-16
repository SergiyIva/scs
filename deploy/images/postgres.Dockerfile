FROM pgvector/pgvector:0.8.6-pg18@sha256:2ba9ca5f2e7daa0f0e7723cba1ee9167bab54efd3640516a44ac1a928dd67e7a

# CVE-2026-150246. Keep the existing Bookworm glibc security update.
RUN apt-get -o APT::Update::Error-Mode=any update \
    && apt-get install -y --no-install-recommends --only-upgrade login passwd libc6 libc-bin libc-l10n locales \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' login)" ge 1:4.13.1+dfsg1-0+deb12u1 \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' passwd)" ge 1:4.13.1+dfsg1-0+deb12u1 \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc6)" ge 2.36-9+deb12u15 \
    && rm -rf /var/lib/apt/lists/*
