#!/bin/bash
# Day-to-day commands for the Azure deployment made by azure-deploy.sh.
#
#   bash deploy/azure-manage.sh doctor    check everything, fix what it can, show logs if still down
#   bash deploy/azure-manage.sh status    replicas, URL, database state
#   bash deploy/azure-manage.sh logs      live logs from every app replica
#   bash deploy/azure-manage.sh scale N   fix the replica count at N (1-10); "scale auto" = back to 0-5 (free)
#   bash deploy/azure-manage.sh pause     stop the database and scale the app to 0 (saves credit)
#   bash deploy/azure-manage.sh resume    start everything again
#   bash deploy/azure-manage.sh delete    delete every Azure resource for this project
set -euo pipefail
cd "$(dirname "$0")/.."
STATE=deploy/.azure-state
[ -f "$STATE" ] || { echo "No deployment found ($STATE missing). Run: bash deploy/azure-deploy.sh"; exit 1; }
while IFS= read -r line || [ -n "$line" ]; do
  key=${line%%=*}; val=${line#*=}
  case "$key" in RG|DB_SERVER|ACR|LOCATION) ;; *) continue ;; esac
  case "$val" in ''|*[!A-Za-z0-9_-]*) continue ;; esac
  eval "$key=\$val"
done < "$STATE"
: "${RG:?deploy/.azure-state has no RG; run deploy/azure-deploy.sh first}"
APP=event-ticketing

case "${1:-status}" in
  doctor)
    # Checks every piece, fixes what it can, and shows the evidence if the site is still down.
    FQDN=$(az containerapp show -g "$RG" -n "$APP" --query properties.configuration.ingress.fqdn -o tsv 2>/dev/null)
    echo "== 1/4 Database server $DB_SERVER"
    DBSTATE=$(az postgres flexible-server show -g "$RG" -n "$DB_SERVER" --query state -o tsv)
    echo "   state: $DBSTATE"
    if [ "$DBSTATE" = "Stopped" ]; then
      echo "   starting it..."; az postgres flexible-server start -g "$RG" -n "$DB_SERVER" -o none
    fi
    if az postgres flexible-server db show -g "$RG" --server-name "$DB_SERVER" --name tickets >/dev/null 2>&1 \
       || az postgres flexible-server db show -g "$RG" --server-name "$DB_SERVER" --database-name tickets >/dev/null 2>&1; then
      echo "   database 'tickets': exists"
    else
      echo "   database 'tickets': missing, creating it..."
      az postgres flexible-server db create -g "$RG" --server-name "$DB_SERVER" --name tickets -o none 2>/dev/null \
        || az postgres flexible-server db create -g "$RG" --server-name "$DB_SERVER" --database-name tickets -o none
    fi
    echo "   firewall rules:"
    az postgres flexible-server firewall-rule list -g "$RG" --name "$DB_SERVER" --query "[].{rule:name,start:startIpAddress,end:endIpAddress}" -o table 2>/dev/null \
      || az postgres flexible-server firewall-rule list -g "$RG" --server-name "$DB_SERVER" --query "[].{rule:name,start:startIpAddress,end:endIpAddress}" -o table 2>/dev/null \
      || echo "   (could not list)"

    echo "== 2/4 Restarting the app with a fresh revision (skips Azure's growing crash-restart delay)"
    az containerapp update -g "$RG" -n "$APP" --set-env-vars "RESTARTED_AT=$(date +%s)" -o none 2>/dev/null

    echo "== 3/4 Waiting up to 4 minutes for https://$FQDN/healthz"
    for _ in $(seq 1 48); do
      body=$(curl -s -m 20 "https://$FQDN/healthz" || true)
      case "$body" in
        *'"status":"ok"'*) echo "   $body"; echo; echo "HEALTHY. Open https://$FQDN"; exit 0 ;;
      esac
      printf '.'
      sleep 5
    done
    echo; echo "   last answer: $body"

    echo "== 4/4 Still not healthy. Evidence:"
    echo "-- revisions:"
    az containerapp revision list -g "$RG" -n "$APP" \
      --query "[].{revision:name, active:properties.active, health:properties.healthState, running:properties.runningState, replicas:properties.replicas}" -o table 2>/dev/null
    echo "-- latest app log:"
    az containerapp logs show -g "$RG" -n "$APP" --type console --tail 25 2>&1 | cut -c1-220
    echo
    echo "Send a screenshot of everything from '== 1/4' down."
    exit 1
    ;;
  status)
    FQDN=$(az containerapp show -g "$RG" -n "$APP" --query properties.configuration.ingress.fqdn -o tsv)
    echo "Site:      https://$FQDN"
    echo "Database:  $(az postgres flexible-server show -g "$RG" -n "$DB_SERVER" --query state -o tsv)"
    echo "Scaling:   $(az containerapp show -g "$RG" -n "$APP" --query "properties.template.scale.[minReplicas,maxReplicas]" -o tsv | tr '\t' '-') replicas"
    echo "Replicas running now:"
    az containerapp replica list -g "$RG" -n "$APP" --query "[].{name:name, created:properties.createdTime, state:properties.runningState}" -o table
    ;;
  logs)
    az containerapp logs show -g "$RG" -n "$APP" --follow --tail 50
    ;;
  scale)
    N=${2:?Usage: azure-manage.sh scale <number> or scale auto}
    if [ "$N" = "auto" ]; then
      az containerapp update -g "$RG" -n "$APP" --min-replicas 0 --max-replicas 5 -o none
      echo "Autoscaling between 0 and 5 replicas (scales to zero when idle, which keeps it free)."
    else
      az containerapp update -g "$RG" -n "$APP" --min-replicas "$N" --max-replicas "$N" -o none
      echo "Fixed at $N replicas. Watch them start: bash deploy/azure-manage.sh status"
      echo "Always-on replicas use the free compute allowance quickly: run 'scale auto' after the demo."
    fi
    ;;
  pause)
    az containerapp update -g "$RG" -n "$APP" --min-replicas 0 --max-replicas 1 -o none
    az postgres flexible-server stop -g "$RG" -n "$DB_SERVER" -o none
    echo "Paused. The site is offline; data is kept. Resume with: bash deploy/azure-manage.sh resume"
    echo "(Azure starts a stopped database again automatically after 7 days.)"
    ;;
  resume)
    az postgres flexible-server start -g "$RG" -n "$DB_SERVER" -o none
    az containerapp update -g "$RG" -n "$APP" --min-replicas 0 --max-replicas 5 -o none
    echo "Resumed. Give it a minute, then: bash deploy/azure-manage.sh status"
    ;;
  delete)
    read -r -p "Delete EVERYTHING in resource group $RG (app, database and all data)? Type yes: " ok
    [ "$ok" = "yes" ] || { echo "Cancelled."; exit 0; }
    az group delete -n "$RG" --yes --no-wait
    rm -f "$STATE"
    echo "Deleting in the background (a few minutes). Nothing more will be charged once it finishes."
    ;;
  *)
    sed -n '2,10p' "$0"; exit 1 ;;
esac
