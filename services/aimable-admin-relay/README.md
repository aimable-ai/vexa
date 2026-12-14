# Aimable admin relay

## Why

Vexa has one admin key, and it reaches every user's meetings and transcripts. Aimable's dedicated customer servers (Your Online) must not hold it. Each such server gets its own relay key instead.

## What

- Relays `GET /admin/users/email/{email}`, `POST /admin/users` and `POST /admin/users/{user_id}/tokens`.
- A key only reaches users whose email is `<slug>.<tenant>.<principal>@capture.aimable.internal`.
- Tokens always get scopes `bot,tx`, with at most 5 per user.
- Vexa has no user-by-id route, so the relay keeps an id → email map in sqlite for users it has looked up or created.

## How

Runs on the Vexa host next to the v012 stack, on port 18058 (IPv4 only, allow-listed in `DOCKER-USER`):

```bash
docker compose -p vexa-admin-relay up -d --build
```

`.env` (mode 600) holds `VEXA_ADMIN_TOKEN` and `RELAY_KEYS` (`slug:<sha256 hex of the key>,...`). The relay reaches admin-api through its published host port `18057`, not over Vexa's internal network.
