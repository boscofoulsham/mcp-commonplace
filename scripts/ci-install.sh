#!/usr/bin/env bash
# CI install. npm skips an optional dependency silently when its install fails (onnxruntime-node fetches a
# binary), and the model tests and the benchmark then fail later. This checks @huggingface/transformers loads
# and retries npm ci up to three times. A hard npm ci failure stops the script at once (set -e); only the
# silent skip is retried.
set -euo pipefail
for attempt in 1 2 3; do
  npm ci
  if node -e "import('@huggingface/transformers').then(() => process.exit(0), () => process.exit(1))"; then exit 0; fi
  echo "::warning::npm ci skipped the optional @huggingface/transformers (attempt $attempt of 3); retrying"
done
echo "::error::the optional @huggingface/transformers did not install after 3 attempts"
exit 1
