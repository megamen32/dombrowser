#!/bin/bash
# Certbot manual DNS-01 hook for a name in the bezrabotnyi.com zone.
#
# The zone is delegated to SpaceWeb (ns1..ns4.spaceweb.*), so the challenge TXT
# is published through the installed local SWeb DNS MCP and confirmed on the
# authoritative servers. DNS-01 is used for names whose public A record does
# not point at this host, because HTTP-01 could not be answered here.
#
# Usage: sweb-acme-dns01.sh auth|cleanup
# CERTBOT_DOMAIN and CERTBOT_VALIDATION are provided by certbot.
set -euo pipefail
mode="${1:-}"
domain="${CERTBOT_DOMAIN:-}"
validation="${CERTBOT_VALIDATION:-}"
zone="${SWEB_ZONE:-bezrabotnyi.com}"
rpc="${SWEB_RPC_BIN:-/usr/local/libexec/sweb-acme-sweb}"
dig_bin="${SWEB_DIG_BIN:-/usr/bin/dig}"

case "$mode" in
  auth|cleanup) ;;
  *) echo 'Usage: sweb-acme-dns01.sh auth|cleanup' >&2; exit 2 ;;
esac
case "$domain" in
  *."$zone") sub="${domain%."$zone"}" ;;
  "$zone") sub='@' ;;
  *) echo "Unexpected certificate domain $domain" >&2; exit 2 ;;
esac
case "$validation" in
  ''|*[!A-Za-z0-9_-]*) echo 'Invalid ACME validation' >&2; exit 2 ;;
esac

if [[ "$sub" == '@' ]]; then
  name='_acme-challenge'
else
  name="_acme-challenge.$sub"
fi
fqdn="$name.$zone."
export SWEB_TXT_NAME="$name"
expected="\"$validation\""
contains_validation() { [[ $'\n'"$1"$'\n' == *$'\n'"$expected"$'\n'* ]]; }

read_authoritative() {
  "$dig_bin" -4 +time=2 +tries=1 "@$1" "$fqdn" TXT +short 2>/dev/null
}

if [[ "$mode" == auth ]]; then
  existing=''
  for read_attempt in {1..10}; do
    if existing="$(read_authoritative ns1.spaceweb.ru)"; then break; fi
    [[ "$read_attempt" -lt 10 ]] || {
      echo 'Cannot read the current authoritative TXT; no mutation submitted' >&2; exit 1; }
    sleep 2
  done
  if ! contains_validation "$existing"; then
    "$rpc" add "$validation" >/dev/null
  fi
else
  "$rpc" del "$validation" >/dev/null
  for attempt in {1..600}; do
    if answer="$(read_authoritative ns1.spaceweb.ru)" && ! contains_validation "$answer"; then
      exit 0
    fi
    sleep 2
  done
  echo 'Primary authoritative DNS has not confirmed TXT cleanup' >&2
  exit 1
fi

# Require two authoritative confirmations and no contradicting responding NS.
# A transport timeout on one authority is not an empty DNS answer.
for attempt in {1..600}; do
  confirmed=0
  mismatched=0
  for ns in ns1.spaceweb.ru ns2.spaceweb.ru ns3.spaceweb.pro ns4.spaceweb.pro; do
    if ! answer="$(read_authoritative "$ns")"; then continue; fi
    if contains_validation "$answer"; then confirmed=$((confirmed + 1)); else mismatched=$((mismatched + 1)); fi
  done
  if [[ "$confirmed" -ge 2 && "$mismatched" -eq 0 ]]; then exit 0; fi
  sleep 2
done
echo 'Authoritative DNS has not confirmed the ACME mutation' >&2
exit 1
