#!/bin/bash
# Deploys Event Ticketing to Microsoft Azure, sized to stay inside the Azure for Students
# free services (no credit card, and normally none of the $100 credit):
#   PostgreSQL B1ms: 750 free hours/month (12 months) = one server running all month
#   Container Registry: 1 free Standard registry (12 months)
#   Container Apps: 180,000 free vCPU-seconds/month, so the app scales to ZERO when idle
#     and wakes on the first visit. Before a demo: bash deploy/azure-manage.sh scale 3
#
#   Azure Container Apps                 runs the app containers, load balances, autoscales 0-5
#   Azure Database for PostgreSQL        managed database (Flexible Server, smallest size)
#   Azure Container Registry             stores the app's Docker image
#   Log Analytics                        collects the containers' logs
#
# Run from the project folder:   bash deploy/azure-deploy.sh
# Run it again after changing code: it builds a new image and rolls it out.
# Needs: Azure CLI (brew install azure-cli), Docker Desktop running, and "az login" done.
set -euo pipefail

cd "$(dirname "$0")/.."
STATE=deploy/.azure-state
APP=event-ticketing
RG=${RG:-event-ticketing-rg}

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# ---------- 0. Checks ----------
command -v az >/dev/null     || fail "Azure CLI not found. Install it with: brew install azure-cli"
command -v docker >/dev/null || fail "Docker not found. Install Docker Desktop."
docker info >/dev/null 2>&1  || fail "Docker Desktop is not running. Run: open -a Docker   (wait for the whale icon), then try again."
az account show >/dev/null 2>&1 || fail "Not logged in to Azure. Run: az login"

SUB_NAME=$(az account show --query name -o tsv)
say "Using Azure subscription: $SUB_NAME"

# Passwords and Gmail settings come from .env if it exists (same file Docker Compose uses).
# Read line by line instead of "source", because values like "Site Admin" contain spaces.
if [ -f .env ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    key=${line%%=*}; val=${line#*=}
    case "$key" in ''|*[!A-Za-z0-9_]*) continue ;; esac
    val=${val%\"}; val=${val#\"}
    export "$key=$val"
  done < .env
fi

# Names and passwords are generated once and saved, so re-running reuses the same resources.
# Read as KEY=VALUE lines (never run as code). A LOCATION typed on the command line wins.
CLI_LOCATION=${LOCATION:-}
if [ -f "$STATE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    key=${line%%=*}; val=${line#*=}
    case "$key" in SUFFIX|RG|DB_SERVER|ACR|ENV_NAME|DB_PASSWORD|SAVED_ADMIN_PASSWORD|LOCATION) ;; *) continue ;; esac
    case "$val" in ''|*[!A-Za-z0-9_-]*) continue ;; esac   # skip anything malformed
    eval "$key=\$val"
  done < "$STATE"
fi
[ -n "$CLI_LOCATION" ] && LOCATION=$CLI_LOCATION
SUFFIX=${SUFFIX:-$(openssl rand -hex 3)}
DB_SERVER=${DB_SERVER:-tickets-db-$SUFFIX}
ACR=${ACR:-eventtickets$SUFFIX}
ENV_NAME=${ENV_NAME:-tickets-env}
DB_USER=ticketadmin
DB_PASSWORD=${DB_PASSWORD:-Tix$(openssl rand -hex 10)Q7}
ADMIN_EMAIL=${ADMIN_EMAIL:-admin@example.com}
if [ -z "${ADMIN_PASSWORD:-}" ] || [ "$ADMIN_PASSWORD" = "admin-change-me" ] || [ "$ADMIN_PASSWORD" = "change-me-to-something-long" ]; then
  # Never put the well-known demo password on the public internet.
  ADMIN_PASSWORD=${SAVED_ADMIN_PASSWORD:-Admin-$(openssl rand -hex 5)}
fi

# ---------- 1. Region ----------
# Azure for Students only allows a few regions, different for each account. Find yours.
if [ -z "${LOCATION:-}" ]; then
  ALLOWED=$(az policy assignment list \
    --query "[?displayName=='Allowed resource deployment regions'].parameters.listOfAllowedLocations.value | [0]" \
    -o tsv 2>/dev/null | tr '\t\n\r' '   ' || true)
  ALLOWED=$(echo $ALLOWED)   # squeeze to one line: "a b c"
  if [ -n "$ALLOWED" ]; then
    echo "Regions your subscription allows: $ALLOWED"
    for pref in koreacentral japaneast japanwest eastasia southeastasia; do
      case " $ALLOWED " in *" $pref "*) LOCATION=$pref; break ;; esac
    done
    LOCATION=${LOCATION:-${ALLOWED%% *}}
  else
    LOCATION=koreacentral
    echo "Could not read a region restriction; trying $LOCATION."
  fi
fi
case "$LOCATION" in
  ''|*[!a-z0-9]*) fail "Could not work out a region (got '$LOCATION'). Run with one from the list above: LOCATION=japanwest bash deploy/azure-deploy.sh" ;;
esac
say "Region: $LOCATION   (to use another: LOCATION=<region> bash deploy/azure-deploy.sh)"

cat > "$STATE" <<EOF
# Created by azure-deploy.sh. Keep it: re-runs reuse these. Never commit it (it is in .gitignore).
SUFFIX=$SUFFIX
LOCATION=$LOCATION
RG=$RG
DB_SERVER=$DB_SERVER
ACR=$ACR
ENV_NAME=$ENV_NAME
DB_PASSWORD=$DB_PASSWORD
SAVED_ADMIN_PASSWORD=$ADMIN_PASSWORD
EOF
chmod 600 "$STATE"

# ---------- 2. One-time setup ----------
say "Installing the Container Apps CLI extension and registering Azure services (first time only)"
az extension add --name containerapp --upgrade --only-show-errors >/dev/null
for ns in Microsoft.App Microsoft.OperationalInsights Microsoft.ContainerRegistry Microsoft.DBforPostgreSQL; do
  az provider register --namespace "$ns" --wait --only-show-errors >/dev/null
done

say "Resource group $RG"
az group create --name "$RG" --location "$LOCATION" --only-show-errors -o none

# ---------- 3. Database ----------
if az postgres flexible-server show -g "$RG" -n "$DB_SERVER" >/dev/null 2>&1; then
  say "Database server $DB_SERVER already exists"
  STATE_NOW=$(az postgres flexible-server show -g "$RG" -n "$DB_SERVER" --query state -o tsv)
  if [ "$STATE_NOW" = "Stopped" ]; then
    say "Starting the paused database"
    az postgres flexible-server start -g "$RG" -n "$DB_SERVER" -o none
  fi
else
  say "Creating PostgreSQL server $DB_SERVER (Burstable B1ms, about 5-10 minutes)"
  az postgres flexible-server create \
    --resource-group "$RG" --name "$DB_SERVER" --location "$LOCATION" \
    --admin-user "$DB_USER" --admin-password "$DB_PASSWORD" \
    --tier Burstable --sku-name Standard_B1ms --storage-size 32 --version 16 \
    --public-access 0.0.0.0 --yes --only-show-errors -o none \
  || fail "Database creation failed. If the error mentions the region or 'not allowed', re-run with another allowed region: LOCATION=<region> bash deploy/azure-deploy.sh (first run: bash deploy/azure-manage.sh delete)"
fi
# Newer Azure CLI versions call the flag --name; older ones --database-name. Try both.
if ! az postgres flexible-server db show -g "$RG" --server-name "$DB_SERVER" --name tickets >/dev/null 2>&1 \
   && ! az postgres flexible-server db show -g "$RG" --server-name "$DB_SERVER" --database-name tickets >/dev/null 2>&1; then
  say "Creating the tickets database"
  az postgres flexible-server db create -g "$RG" --server-name "$DB_SERVER" --name tickets --only-show-errors -o none 2>/dev/null \
    || az postgres flexible-server db create -g "$RG" --server-name "$DB_SERVER" --database-name tickets --only-show-errors -o none \
    || fail "Could not create the 'tickets' database (see the error above)."
fi
DB_HOST="$DB_SERVER.postgres.database.azure.com"
DATABASE_URL="postgres://$DB_USER:$DB_PASSWORD@$DB_HOST:5432/tickets"

# ---------- 4. Image ----------
if ! az acr show -n "$ACR" -g "$RG" >/dev/null 2>&1; then
  say "Creating container registry $ACR"
  az acr create -g "$RG" -n "$ACR" --sku Standard --admin-enabled true --location "$LOCATION" --only-show-errors -o none
fi
TAG=v$(date +%Y%m%d-%H%M%S)
IMAGE="$ACR.azurecr.io/$APP:$TAG"
say "Building the image for Azure's Linux servers (linux/amd64) and uploading it"
az acr login -n "$ACR" --only-show-errors
docker buildx build --platform linux/amd64 -t "$IMAGE" --push .
ACR_USER=$(az acr credential show -n "$ACR" --query username -o tsv)
ACR_PASS=$(az acr credential show -n "$ACR" --query "passwords[0].value" -o tsv)

# ---------- 5. Container Apps environment ----------
if ! az containerapp env show -g "$RG" -n "$ENV_NAME" >/dev/null 2>&1; then
  say "Creating the Container Apps environment (also creates a Log Analytics workspace for logs)"
  az containerapp env create -g "$RG" -n "$ENV_NAME" --location "$LOCATION" --only-show-errors -o none
fi

# ---------- 6. The app ----------
# Settings are environment variables; passwords are Container Apps secrets.
SECRETS=("db-url=$DATABASE_URL" "admin-password=$ADMIN_PASSWORD")
ENVVARS=(
  "DATABASE_URL=secretref:db-url" "PGSSL=true" "PG_POOL_MAX=5"
  "ADMIN_EMAIL=$ADMIN_EMAIL" "ADMIN_PASSWORD=secretref:admin-password" "ADMIN_NAME=${ADMIN_NAME:-Site Admin}"
  "EVENT_TZ=${EVENT_TZ:-Asia/Seoul}" "CHAOS_ENABLED=${CHAOS_ENABLED:-true}"
)
if [ -n "${SMTP_HOST:-}" ] && [ "$SMTP_HOST" != "mailpit" ]; then
  SECRETS+=("smtp-pass=${SMTP_PASS:-}")
  ENVVARS+=("SMTP_HOST=$SMTP_HOST" "SMTP_PORT=${SMTP_PORT:-465}" "SMTP_USER=${SMTP_USER:-}"
            "SMTP_PASS=secretref:smtp-pass" "MAIL_FROM=${MAIL_FROM:-Event Tickets <${SMTP_USER:-}>}")
  echo "Email: real SMTP via $SMTP_HOST"
else
  echo "Email: no SMTP set in .env, so emails are written to the app logs (see README to add Gmail)."
fi

if az containerapp show -g "$RG" -n "$APP" >/dev/null 2>&1; then
  say "Updating the app to the new image $TAG"
  az containerapp secret set -g "$RG" -n "$APP" --secrets "${SECRETS[@]}" --only-show-errors -o none
  az containerapp update -g "$RG" -n "$APP" --image "$IMAGE" --set-env-vars "${ENVVARS[@]}" --only-show-errors -o none
else
  say "Creating the app: 0 to 5 replicas (scales to zero when idle to stay free)"
  az containerapp create -g "$RG" -n "$APP" --environment "$ENV_NAME" \
    --image "$IMAGE" \
    --registry-server "$ACR.azurecr.io" --registry-username "$ACR_USER" --registry-password "$ACR_PASS" \
    --target-port 3000 --ingress external \
    --cpu 0.25 --memory 0.5Gi \
    --min-replicas 0 --max-replicas 5 \
    --scale-rule-name http-load --scale-rule-type http --scale-rule-http-concurrency 30 \
    --secrets "${SECRETS[@]}" \
    --env-vars "${ENVVARS[@]}" \
    --only-show-errors -o none
fi

FQDN=$(az containerapp show -g "$RG" -n "$APP" --query properties.configuration.ingress.fqdn -o tsv)
URL="https://$FQDN"
# Email links must point at the public address.
az containerapp update -g "$RG" -n "$APP" --set-env-vars "APP_URL=$URL" --only-show-errors -o none

# ---------- 7. Check it ----------
say "Waiting for the app to answer"
for _ in $(seq 1 40); do
  if curl -fsS "$URL/healthz" >/dev/null 2>&1; then break; fi
  sleep 5
done
curl -fsS "$URL/healthz" >/dev/null 2>&1 || fail "The app did not become healthy. See its logs: bash deploy/azure-manage.sh logs"

cat <<EOF

$(printf '\033[32m')Deployed!$(printf '\033[0m')

  Site:         $URL
  Admin login:  $ADMIN_EMAIL / $ADMIN_PASSWORD
  Status:       bash deploy/azure-manage.sh status
  Logs:         bash deploy/azure-manage.sh logs
  Before a demo (3 replicas always on):  bash deploy/azure-manage.sh scale 3
  After the demo (back to free 0-5):     bash deploy/azure-manage.sh scale auto
  Delete everything after grading:       bash deploy/azure-manage.sh delete

When idle the app scales to zero, so the first visit takes about 10-20 seconds to wake it.

The admin password is saved in deploy/.azure-state. The phone camera scanner works here (HTTPS).
EOF
