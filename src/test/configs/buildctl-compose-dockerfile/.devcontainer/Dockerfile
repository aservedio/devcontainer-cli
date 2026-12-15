#  Copyright (c) Microsoft Corporation. All rights reserved.
#  Licensed under the MIT License. See License.txt in the project root for license information.

# Target should skip this stage
FROM alpine:3 AS false-start

FROM debian:bookworm-slim AS desired-image
ARG MARKER
# Fails the build unless the build arg, extra host and secret reach BuildKit.
RUN --mount=type=secret,id=test_secret_id \
    test "${MARKER}" = from-compose-args \
    && getent hosts buildctl-test-host | grep -q 10.1.2.3 \
    && grep -q buildctl-test-secret /run/secrets/test_secret_id \
    && echo "${MARKER}" > /var/test-marker

# Target should skip this stage
FROM alpine:3 AS false-finish
