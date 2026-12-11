#!/usr/bin/env bash
# Runs a built image the way deployments do, and fails unless it migrates, starts as the `node` user with mounted keys
# only root can read (as Kubernetes mounts a Secret), logs JSON and stops cleanly. CI runs it; it builds nothing.
#
# Usage: scripts/test-image.sh <image>
# Needs docker (on Linux, for --network host), openssl, curl, and DATABASE_URL naming a database it may migrate.
set -euo pipefail

image="${1:?usage: $0 <image>}"
: "${DATABASE_URL:?set DATABASE_URL to a database this may migrate}"
port=3999
name="meta-image-test-$$"
work="$(mktemp -d)"

cleanup() {
  docker rm -f "${name}" >/dev/null 2>&1 || true
  rm -rf "${work}"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1" >&2
  docker logs "${name}" >&2 2>/dev/null || true
  exit 1
}

echo "==> the command runs as node"
user="$(docker run --rm "${image}" id -un)"
[ "${user}" = "node" ] || fail "commands run as '${user}', wanted node"

echo "==> prisma migrate deploy runs from the image"
docker run --rm --network host -e DATABASE_URL "${image}" pnpm exec prisma migrate deploy

# Directories anyone can enter, key files only root can read.
umask 022
mkdir "${work}/jwt" "${work}/voucher"
openssl genpkey -algorithm ED25519 -out "${work}/jwt/private.pem"
openssl pkey -in "${work}/jwt/private.pem" -pubout -out "${work}/jwt/public.pem"
openssl genpkey -algorithm ED25519 -out "${work}/voucher/private_key_pem"
claim_public_key="$(openssl pkey -in "${work}/voucher/private_key_pem" -pubout -outform DER | tail -c 32 | od -An -v -tx1 | tr -d ' \n')"
docker run --rm --entrypoint sh -v "${work}:/work" "${image}" \
  -c 'chown 0:0 /work/jwt/* /work/voucher/* && chmod 0400 /work/jwt/* /work/voucher/*'

echo "==> the service starts with root-only keys"
docker run -d --name "${name}" --network host \
  -e DATABASE_URL -e PORT="${port}" \
  -e KEYS_DIR=/etc/eotha/keys \
  -e INTEL_VOUCHER_PRIVATE_KEY_FILE=/etc/eotha/intel-voucher/private_key_pem \
  -e CLAIM_PUBLIC_KEY="${claim_public_key}" \
  -e INTERNAL_RTSE_CREDENTIAL=image-test-only-workload-credential-0123456789 \
  -v "${work}/jwt:/etc/eotha/keys:ro" \
  -v "${work}/voucher:/etc/eotha/intel-voucher:ro" \
  "${image}" >/dev/null

ready=""
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${port}/ready" >/dev/null 2>&1; then ready=yes; break; fi
  [ "$(docker inspect -f '{{.State.Running}}' "${name}")" = "true" ] || break
  sleep 1
done
[ -n "${ready}" ] || fail "/ready never answered 200"

echo "==> node is process 1 and is not root"
uid="$(docker exec "${name}" awk '/^Uid:/ { print $2 }' /proc/1/status)"
[ "${uid}" != "0" ] || fail "process 1 runs as root"
command_line="$(docker exec "${name}" sh -c "tr '\\0' ' ' < /proc/1/cmdline")"
[[ "${command_line}" == "node src/app.js"* ]] || fail "process 1 is '${command_line}', wanted node src/app.js"

echo "==> logs are JSON"
logs="$(docker logs "${name}" 2>/dev/null)"
grep -q '^{"level":' <<< "${logs}" || fail "no JSON log line"

echo "==> SIGTERM stops it cleanly"
docker stop -t 15 "${name}" >/dev/null
code="$(docker inspect -f '{{.State.ExitCode}}' "${name}")"
[ "${code}" = "0" ] || fail "exit code ${code} after SIGTERM, wanted 0"

echo "image test passed"
