# SPDX-FileCopyrightText: 2026 Bebeberloga contributors
# SPDX-License-Identifier: Apache-2.0
#
# tc для сценария loss: потери пакетов в сети контейнера LiveKit.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends iproute2 && rm -r /var/lib/apt/lists/*
ENTRYPOINT ["tc"]
