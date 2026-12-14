"""Vexa admin relay for Aimable's dedicated customer servers.

A dedicated server (Your Online) provisions its Capture users on this shared Vexa
without the Vexa admin key: that key reaches every customer's users, meetings and
transcripts. The server gets a relay key of its own instead. Each key only reaches
Vexa users whose synthetic email is ``<slug>.<tenant>.<principal>@capture.aimable.internal``.

Relayed, the three calls provisioning makes:
- GET  /admin/users/email/{email}
- POST /admin/users
- POST /admin/users/{user_id}/tokens   (always scopes bot,tx)

Vexa has no user-by-id lookup, so the relay remembers which user id belongs to which
email when it looks one up or creates one, and only mints tokens for those ids.
An email outside the key's slug reads as "not found" while Vexa is healthy and 503
when it is not, so the server's status check still reflects Vexa.

Config (env):
- VEXA_ADMIN_URL      e.g. http://admin-api:8001
- VEXA_ADMIN_TOKEN    the real admin key; never leaves this host
- RELAY_KEYS          "youronline:<sha256 hex of the key>,..." (only hashes stored)
- RELAY_DB            sqlite file for the id -> email map
"""
from __future__ import annotations

import hashlib
import hmac
import logging
import os
import re
import sqlite3

import httpx
from fastapi import FastAPI, Header, HTTPException, Path, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("admin-relay")

VEXA = os.environ["VEXA_ADMIN_URL"].rstrip("/")
ADMIN_TOKEN = os.environ["VEXA_ADMIN_TOKEN"]
KEYS = {
    expected: slug
    for slug, _, expected in (e.strip().partition(":") for e in os.environ["RELAY_KEYS"].split(","))
    if slug and expected
}
DB = sqlite3.connect(os.environ.get("RELAY_DB", "/data/relay.db"), check_same_thread=False)
DB.execute("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT NOT NULL)")
# Vexa tokens never expire and the platform mints one per principal, so a cap bounds a leaked relay key.
MAX_TOKENS_PER_USER = 5

app = FastAPI(title="Aimable Vexa admin relay", docs_url=None, redoc_url=None, openapi_url=None)


class UserCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: str = Field(max_length=254)
    name: str | None = Field(default=None, max_length=255)


def _slug(key: str) -> str:
    digest = hashlib.sha256(key.encode()).hexdigest() if key else ""
    for expected, slug in KEYS.items():
        if digest and hmac.compare_digest(digest, expected):
            return slug
    raise HTTPException(403, "Invalid or missing admin token.")


def _owns(slug: str, email: str) -> bool:
    return re.fullmatch(rf"{re.escape(slug)}\.[0-9a-f-]+\.[0-9a-f-]+@capture\.aimable\.internal", email) is not None


def _remember(slug: str, user: dict) -> dict:
    if not _owns(slug, user["email"]):
        log.warning("%s: Vexa answered with a foreign user %s", slug, user["id"])
        raise HTTPException(404, "User not found")
    DB.execute("INSERT OR REPLACE INTO users (id, email) VALUES (?, ?)", (user["id"], user["email"]))
    DB.commit()
    return user


async def _vexa(method: str, path: str, **kw) -> httpx.Response:
    try:
        async with httpx.AsyncClient(timeout=20) as client:
            return await client.request(method, f"{VEXA}{path}", headers={"X-Admin-API-Key": ADMIN_TOKEN}, **kw)
    except httpx.HTTPError as e:
        log.warning("Vexa admin unreachable: %s", e)
        raise HTTPException(503, "Meeting service unreachable") from e


def _relay(resp: httpx.Response):
    if resp.status_code >= 400:
        try:
            detail = resp.json().get("detail")
        except (ValueError, AttributeError):
            detail = None
        raise HTTPException(resp.status_code if resp.status_code < 500 else 502, detail)
    return resp.json()


@app.get("/health")
async def health() -> dict:
    return {"status": "ok"}


@app.get("/admin/users/email/{email}")
async def get_user_by_email(email: str, x_admin_api_key: str = Header(default="")) -> dict:
    slug = _slug(x_admin_api_key)
    if not _owns(slug, email):
        # The server's status check probes with an email no key owns: answer with Vexa's own health.
        if (await _vexa("GET", "/health")).status_code >= 400:
            raise HTTPException(503, "Meeting service unreachable")
        raise HTTPException(404, "User not found")
    return _remember(slug, _relay(await _vexa("GET", f"/admin/users/email/{email}")))


@app.post("/admin/users")
async def create_user(body: UserCreate, x_admin_api_key: str = Header(default="")) -> dict:
    slug = _slug(x_admin_api_key)
    if not _owns(slug, body.email):
        raise HTTPException(403, "This key can only create its own environment's users.")
    log.info("%s creates %s", slug, body.email)
    return _remember(slug, _relay(await _vexa("POST", "/admin/users", json=body.model_dump(exclude_none=True))))


@app.post("/admin/users/{user_id}/tokens", status_code=201)
async def create_token(user_id: int = Path(ge=1, le=2**63 - 1), x_admin_api_key: str = Header(default="")) -> dict:
    slug = _slug(x_admin_api_key)
    row = DB.execute("SELECT email FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None or not _owns(slug, row[0]):
        raise HTTPException(404, "User not found")
    if len(_relay(await _vexa("GET", f"/admin/users/{user_id}/tokens"))) >= MAX_TOKENS_PER_USER:
        raise HTTPException(429, f"User already has {MAX_TOKENS_PER_USER} tokens.")
    log.info("%s mints a token for %s", slug, row[0])
    return _relay(await _vexa("POST", f"/admin/users/{user_id}/tokens", params={"scopes": "bot,tx"}))


@app.exception_handler(HTTPException)
async def _http_error(_: Request, exc: HTTPException) -> JSONResponse:
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
