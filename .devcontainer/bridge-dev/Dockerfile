FROM node:22.17.0-bookworm

ENV DEBIAN_FRONTEND=noninteractive
ENV RUSTUP_HOME=/usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo
ENV PATH=/usr/local/cargo/bin:${PATH}

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      bash \
      binaryen \
      ca-certificates \
      curl \
      git \
      openssh-client \
      build-essential \
      libssl-dev \
      pkg-config \
      protobuf-compiler \
      python3 \
    && rm -rf /var/lib/apt/lists/*

RUN curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain stable --target wasm32-unknown-unknown \
    && cargo install wasm-bindgen-cli --locked \
    && chmod -R a+w "${RUSTUP_HOME}" "${CARGO_HOME}"

RUN corepack enable
