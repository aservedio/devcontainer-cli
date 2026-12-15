#  Copyright (c) Microsoft Corporation. All rights reserved.
#  Licensed under the MIT License. See License.txt in the project root for license information.

# Target should skip this stage
FROM alpine:3 AS false-start

FROM debian:bookworm-slim AS desired-image
ARG MARKER
RUN echo "${MARKER}" > /var/test-marker

# Target should skip this stage
FROM alpine:3 AS false-finish
