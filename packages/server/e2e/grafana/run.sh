#!/usr/bin/env bash
# Opens both dashboards in a real Grafana with a day of sample data, and fails if a panel shows an
# error, is missing or is empty. Pictures go to <out>.
# Usage: run.sh <grafana version> <out>      (needs Docker, Node 26 and Chrome)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); grafana=$1; out=$2; work=$(mktemp -d)
prometheus=prom/prometheus:v3.17.0
cleanup() { docker rm -f teriac-prometheus teriac-grafana >/dev/null 2>&1 || true; docker network rm teriac-monitoring >/dev/null 2>&1 || true; }
trap cleanup EXIT; cleanup
mkdir -p "$out"
node "$here/sample.mjs" "$work/sample.txt"
chmod -R a+rwX "$work"
docker run --rm -u "$(id -u)" -v "$work:/w" --entrypoint promtool "$prometheus" tsdb create-blocks-from openmetrics /w/sample.txt /w/tsdb > /dev/null
echo 'global: { scrape_interval: 60s }' > "$work/prometheus.yml"
docker network create teriac-monitoring > /dev/null
# The data stops when it was made: look back an hour, so "now" still finds it.
docker run -d --name teriac-prometheus --network teriac-monitoring --network-alias prometheus -u "$(id -u)" -v "$work:/w" "$prometheus" \
  --config.file=/w/prometheus.yml --storage.tsdb.path=/w/tsdb --query.lookback-delta=1h > /dev/null
docker run -d --name teriac-grafana --network teriac-monitoring -p 127.0.0.1:3000:3000 \
  -e GF_AUTH_ANONYMOUS_ENABLED=true -e GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer -e GF_PLUGINS_PREINSTALL_DISABLED=true \
  -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false -e GF_NEWS_NEWS_FEED_ENABLED=false \
  -v "$here/provisioning:/etc/grafana/provisioning:ro" -v "$here/../../../../charts/teriac-server/monitoring:/monitoring:ro" "grafana/grafana:$grafana" > /dev/null
for _ in $(seq 60); do curl -sf localhost:3000/api/dashboards/uid/teriac-projects > /dev/null && break; sleep 2; done
node "$here/check.mjs" http://localhost:3000 "$out" || { docker logs teriac-grafana 2>&1 | grep -iE 'level=(error|warn)' | tail -20; exit 1; }
