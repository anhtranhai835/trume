#!/usr/bin/env bash
set -euo pipefail

if [[ ! -t 0 || ! -t 1 ]]; then
  printf 'Run this wizard in an interactive terminal.\n' >&2
  exit 1
fi

stage_index=0

stage() {
  stage_index=$((stage_index + 1))
  printf '\nStage %s/%s — %s\n' "$stage_index" "$total_stages" "$1"
}

show_url() {
  local url="$1"
  printf 'Open %s\n' "$url"
  if command -v wslview >/dev/null 2>&1; then
    wslview "$url" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 || true
  elif command -v open >/dev/null 2>&1; then
    open "$url" >/dev/null 2>&1 || true
  elif command -v explorer.exe >/dev/null 2>&1; then
    explorer.exe "$url" >/dev/null 2>&1 || true
  fi
}

confirm_completed() {
  local answer
  printf '%s [y/N] ' "$1"
  read -r answer
  case "$answer" in
    y|Y|yes|Yes|YES) ;;
    *) printf 'Stopped at stage %s.\n' "$stage_index"; exit 1 ;;
  esac
}

# STAGES: Replace this example. Keep browser actions and secret entry with the operator.
run_wizard() {
  local total_stages=1
  stage 'Confirm the target environment'
  printf 'In the provider dashboard, check that the selected environment matches the release plan.\n'
  confirm_completed 'Does the environment match the release plan?'
  printf '\nManual stages complete. Return the verification result to the release owner.\n'
}

run_wizard
