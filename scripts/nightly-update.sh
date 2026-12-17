#!/bin/sh
# Example nightly update (cron on the swarm manager): pull the newest image and restart the service.
# Restarting also re-fetches every game repo, so the nightly run ships new game versions too.
# Live rooms and matches are dropped by the restart (state is in memory), so run it at night.
set -eu
SERVICE="${1:-play_server}"
IMAGE="${2:-ghcr.io/stewie-steward/play-server:latest}"
docker service update --image "$IMAGE" --force "$SERVICE"
