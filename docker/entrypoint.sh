#!/bin/sh
# Runs the container's command as the unprivileged `node` user.
#
# Deployments mount keys that user may not be able to read: a Kubernetes Secret volume is owned by root, often with
# mode 0400. So, started as root, this copies each such file to a directory only `node` can read, points the matching
# variable at the copy, and drops root for good. Files `node` can already read are used where they are.
# Started as any other user, it just runs the command.
set -eu

[ "$(id -u)" = "0" ] || exec "$@"

run_user=node
copy_dir=/run/eotha-keys

readable() { setpriv --reuid="$run_user" --regid="$run_user" --init-groups test -r "$1"; }

# private_copy <source> <name>: copy a key where only the run user can read it.
private_copy() {
  install -d -m 0700 -o "$run_user" -g "$run_user" "$copy_dir"
  install -m 0400 -o "$run_user" -g "$run_user" "$1" "$copy_dir/$2"
}

# The login key pair is found by directory, so both files move together.
keys_dir="${KEYS_DIR:-keys}"
if [ -f "$keys_dir/private.pem" ] && [ -f "$keys_dir/public.pem" ]; then
  if ! readable "$keys_dir/private.pem" || ! readable "$keys_dir/public.pem"; then
    private_copy "$keys_dir/private.pem" private.pem
    private_copy "$keys_dir/public.pem" public.pem
    export KEYS_DIR="$copy_dir"
  fi
fi

voucher="${INTEL_VOUCHER_PRIVATE_KEY_FILE:-}"
if [ -n "$voucher" ] && [ -f "$voucher" ] && ! readable "$voucher"; then
  private_copy "$voucher" intel-voucher.pem
  export INTEL_VOUCHER_PRIVATE_KEY_FILE="$copy_dir/intel-voucher.pem"
fi

enforcement="${ENFORCEMENT_PRIVATE_KEY_FILE:-}"
if [ -n "$enforcement" ] && [ -f "$enforcement" ] && ! readable "$enforcement"; then
  private_copy "$enforcement" enforcement.pem
  export ENFORCEMENT_PRIVATE_KEY_FILE="$copy_dir/enforcement.pem"
fi

# A comma-separated list: each unreadable file is copied and its entry rewritten.
if [ -n "${LOGIN_PUBLIC_KEY_FILES:-}" ]; then
  list=""
  count=0
  saved_ifs="$IFS"
  IFS=,
  set -f
  for entry in $LOGIN_PUBLIC_KEY_FILES; do
    IFS="$saved_ifs"
    file="$(printf '%s' "$entry" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
    if [ -n "$file" ] && [ -f "$file" ] && ! readable "$file"; then
      count=$((count + 1))
      private_copy "$file" "login-public-$count.pem"
      file="$copy_dir/login-public-$count.pem"
    fi
    list="${list:+$list,}$file"
  done
  set +f
  IFS="$saved_ifs"
  export LOGIN_PUBLIC_KEY_FILES="$list"
fi

claim="${CLAIM_PUBLIC_KEY_FILE:-}"
if [ -n "$claim" ] && [ -f "$claim" ] && ! readable "$claim"; then
  private_copy "$claim" claim-public.key
  export CLAIM_PUBLIC_KEY_FILE="$copy_dir/claim-public.key"
fi

export HOME="$(getent passwd "$run_user" | cut -d: -f6)"
exec setpriv --reuid="$run_user" --regid="$run_user" --init-groups "$@"
