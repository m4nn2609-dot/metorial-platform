ARG NODE_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
FROM ${NODE_IMAGE} AS worker
WORKDIR /worker
COPY dist/ ./
COPY deploy/package.json ./
COPY dist/regex-engine/re2.js dist/regex-engine/re2.wasm ./node_modules/re2-wasm/build/wasm/
COPY dist/regex-engine/LICENSE ./node_modules/re2-wasm/LICENSE
COPY deploy/RE2-LICENSE ./node_modules/re2-wasm/RE2-LICENSE
USER 65532:65532
ENTRYPOINT ["node", "--max-old-space-size=96", "/worker/worker.js", "--hard-isolation"]

FROM worker AS probe
COPY test/fixtures/isolation-probe.mjs ./
ENTRYPOINT ["node", "--max-old-space-size=96", "/worker/isolation-probe.mjs"]

FROM worker AS release
