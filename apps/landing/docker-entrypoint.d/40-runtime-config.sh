#!/bin/sh
set -eu

raw_id="${UMAMI_WEBSITE_ID:-${VITE_UMAMI_WEBSITE_ID:-}}"
raw_url="${UMAMI_SCRIPT_URL:-${VITE_UMAMI_SCRIPT_URL:-}}"
raw_app_downloads="${ENABLE_APP_DOWNLOADS:-${VITE_ENABLE_APP_DOWNLOADS:-}}"
raw_self_hosted="${ENABLE_SELF_HOSTED:-${VITE_ENABLE_SELF_HOSTED:-}}"
raw_cms_url="${CMS_URL:-${VITE_CMS_URL:-}}"

# Restrict to safe identifier/URL/flag characters so config.js is immune to injection.
clean_id="$(printf '%s' "$raw_id" | tr -cd 'A-Za-z0-9_-')"
clean_url="$(printf '%s' "$raw_url" | tr -cd 'A-Za-z0-9._:/-')"
clean_app_downloads="$(printf '%s' "$raw_app_downloads" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
clean_self_hosted="$(printf '%s' "$raw_self_hosted" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
clean_cms_url="$(printf '%s' "$raw_cms_url" | tr -cd 'A-Za-z0-9._:/-')"

cat > /usr/share/nginx/html/config.js <<EOF
window.__DARTCLIP_CONFIG__ = {"umamiWebsiteId":"${clean_id}","umamiScriptUrl":"${clean_url}","enableAppDownloads":"${clean_app_downloads}","enableSelfHosted":"${clean_self_hosted}","cmsUrl":"${clean_cms_url}"};
EOF
