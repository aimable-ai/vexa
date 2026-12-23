#!/bin/sh
# Posts to Slack once per live Teams meeting whose bot logs "[bot] NO AUDIO" (people speak, no sound arrives).
# Usage (cron, every 2 min): no_audio_alert.sh <webhook>
SENT="$HOME/.no_audio_alert_sent"
touch "$SENT"
for bot in $(docker ps --filter name=vexa-mtg- --format '{{.Names}}'); do
  grep -qxF "$bot" "$SENT" && continue
  docker logs "$bot" 2>&1 | grep -qF '[bot] NO AUDIO' || continue
  curl -sf -m 10 -X POST -H "Content-type: application/json" \
    --data "{\"text\":\"<@U09RTSAPM5H> :red_circle: *Meeting bot hears nothing* while people speak: $bot\"}" "$1" >/dev/null \
    && echo "$bot" >> "$SENT"
done
