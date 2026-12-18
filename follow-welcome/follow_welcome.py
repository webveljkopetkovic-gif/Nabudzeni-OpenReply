"""
Follow-welcome bot: greets new followers of one Instagram account by DM.

Instagram's official API does not report new followers, so this runs outside
OpenReply on Instagram's private (mobile app) API through instagrapi, logged in
as the account itself. That breaks Instagram's terms and can get the account
challenged, rate limited or blocked. Run it only with the account owner's
agreement, keep the limits low, and stop it if Instagram starts asking for
checks. See README.md.

What it does, every POLL_MINUTES:
  1. reads the newest FETCH_COUNT followers (newest first),
  2. on its very first run only records them (BASELINE) and sends nothing,
  3. greets each follower it has never seen, within the hourly and daily caps
     and the sending hours, and records every one in FollowerWelcome.

The greeting is the first message of the account's first-DM campaign in
OpenReply (its first question, for a question flow), so a reply continues in
OpenReply exactly as if the person had written first. FOLLOW_WELCOME_MESSAGE
overrides it.

Nothing is sent unless FOLLOW_WELCOME_ENABLED=true. Without it every greeting
is logged as DRY_RUN.
"""

from __future__ import annotations

import json
import logging
import os
import random
import re
import signal
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Optional, Protocol, Sequence
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

log = logging.getLogger("follow-welcome")

# Connection-string parameters Prisma understands but libpq does not.
PRISMA_ONLY_PARAMS = {"schema", "pgbouncer", "connection_limit", "pool_timeout", "socket_timeout", "statement_cache_size"}


# ─── Configuration ──────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Config:
    database_url: str
    ig_username: str
    session_file: Path
    enabled: bool = False
    message_override: Optional[str] = None
    poll_minutes: int = 30
    fetch_count: int = 50
    max_per_hour: int = 8
    max_per_day: int = 40
    send_hours: tuple[int, int] = (8, 22)
    tz: str = "Europe/Belgrade"
    min_gap_s: int = 45
    max_gap_s: int = 120

    @staticmethod
    def from_env(env: dict[str, str] = os.environ) -> "Config":  # type: ignore[assignment]
        def need(name: str) -> str:
            value = env.get(name, "").strip()
            if not value:
                raise SystemExit(f"{name} is required")
            return value

        start, _, end = env.get("SEND_HOURS", "8-22").partition("-")
        return Config(
            database_url=need("DATABASE_URL"),
            ig_username=need("IG_USERNAME").lstrip("@"),
            session_file=Path(env.get("IG_SESSION_FILE", "session.json")),
            enabled=env.get("FOLLOW_WELCOME_ENABLED", "").lower() == "true",
            message_override=env.get("FOLLOW_WELCOME_MESSAGE") or None,
            poll_minutes=int(env.get("POLL_MINUTES", "30")),
            fetch_count=int(env.get("FETCH_COUNT", "50")),
            max_per_hour=int(env.get("MAX_PER_HOUR", "8")),
            max_per_day=int(env.get("MAX_PER_DAY", "40")),
            send_hours=(int(start), int(end or 22)),
            tz=env.get("TZ_NAME", "Europe/Belgrade"),
            min_gap_s=int(env.get("MIN_GAP_SECONDS", "45")),
            max_gap_s=int(env.get("MAX_GAP_SECONDS", "120")),
        )


def libpq_url(url: str) -> tuple[str, Optional[str]]:
    """The Prisma DATABASE_URL as libpq accepts it, plus its ?schema= if any."""
    parts = urlsplit(url)
    query = parse_qsl(parts.query, keep_blank_values=True)
    schema = next((v for k, v in query if k == "schema"), None)
    kept = [(k, v) for k, v in query if k not in PRISMA_ONLY_PARAMS]
    return urlunsplit(parts._replace(query=urlencode(kept))), schema


# ─── Pure helpers ───────────────────────────────────────────────────────────


def render_greeting(template: str, username: str) -> str:
    # A {link} token is dropped: links do not belong in a cold DM, and the
    # campaign's tracked links only exist inside OpenReply.
    text = template.replace("{username}", username).replace("{link}", "")
    return re.sub(r"[ \t]{2,}", " ", text).strip()


def greeting_from_campaign(dm_message: str, flow_enabled: bool, flow_steps: object) -> Optional[str]:
    """The text OpenReply would send first: a flow's first question with its
    answers listed (the private API has no buttons), or the campaign's DM."""
    if flow_enabled and isinstance(flow_steps, list) and flow_steps:
        first = flow_steps[0] if isinstance(flow_steps[0], dict) else {}
        text = str(first.get("text", "")).strip()
        options = [str(o).strip() for o in first.get("options", []) if str(o).strip()]
        if text:
            return text + ("\n\n" + "\n".join(f"• {o}" for o in options) if options else "")
    text = (dm_message or "").strip()
    return text or None


def new_followers(followers: Sequence, known_pks: set[str]) -> list:
    """Followers never seen before, oldest follow first (the API lists newest
    first), so greetings go out in the order people followed."""
    fresh = [f for f in followers if str(f.pk) not in known_pks]
    return list(reversed(fresh))


def within_send_hours(now: datetime, hours: tuple[int, int], tz: str) -> bool:
    local = now.astimezone(ZoneInfo(tz))
    start, end = hours
    return start <= local.hour < end


def sends_allowed(sent_last_hour: int, sent_last_day: int, max_hour: int, max_day: int) -> int:
    return max(0, min(max_hour - sent_last_hour, max_day - sent_last_day))


# ─── Storage (OpenReply's Postgres) ─────────────────────────────────────────


class Store:
    def __init__(self, database_url: str):
        import psycopg

        url, schema = libpq_url(database_url)
        self.conn = psycopg.connect(url, autocommit=True)
        if schema:
            self.conn.execute(f'SET search_path TO "{schema}"')

    def account_id(self, username: str) -> str:
        row = self.conn.execute(
            'SELECT "id" FROM "InstagramAccount" WHERE lower("username") = lower(%s) ORDER BY "connectedAt" DESC LIMIT 1',
            (username,),
        ).fetchone()
        if not row:
            raise SystemExit(
                f"No Instagram account @{username} is connected in OpenReply. Connect it there first."
            )
        return row[0]

    def greeting_template(self, account_id: str) -> Optional[str]:
        row = self.conn.execute(
            'SELECT "dmMessage", "flowEnabled", "flowSteps" FROM "Automation" '
            'WHERE "instagramAccountId" = %s AND "firstDmTrigger" AND "isActive" '
            'ORDER BY "createdAt" ASC LIMIT 1',
            (account_id,),
        ).fetchone()
        if not row:
            return None
        steps = row[2] if not isinstance(row[2], str) else json.loads(row[2])
        return greeting_from_campaign(row[0], row[1], steps)

    def has_any(self, account_id: str) -> bool:
        return (
            self.conn.execute(
                'SELECT 1 FROM "FollowerWelcome" WHERE "instagramAccountId" = %s LIMIT 1',
                (account_id,),
            ).fetchone()
            is not None
        )

    def known_pks(self, account_id: str, pks: Iterable[str]) -> set[str]:
        pks = list(pks)
        if not pks:
            return set()
        rows = self.conn.execute(
            'SELECT "followerPk" FROM "FollowerWelcome" WHERE "instagramAccountId" = %s AND "followerPk" = ANY(%s)',
            (account_id, pks),
        ).fetchall()
        return {r[0] for r in rows}

    def sent_in_last_hours(self, account_id: str, hours: int) -> int:
        # Measured on the database clock, the same one that stamped createdAt,
        # so the server's time zone cannot shift the caps.
        row = self.conn.execute(
            'SELECT count(*) FROM "FollowerWelcome" WHERE "instagramAccountId" = %s '
            "AND \"status\" IN ('SENT', 'PENDING') AND \"createdAt\" >= now() - %s * interval '1 hour'",
            (account_id, hours),
        ).fetchone()
        return int(row[0])

    def insert(self, account_id: str, pk: str, username: str, status: str) -> bool:
        """Record a follower. False when another run already did."""
        cur = self.conn.execute(
            'INSERT INTO "FollowerWelcome" ("id", "instagramAccountId", "followerPk", "username", "status") '
            "VALUES (%s, %s, %s, %s, %s) ON CONFLICT (\"instagramAccountId\", \"followerPk\") DO NOTHING",
            (uuid.uuid4().hex, account_id, pk, username, status),
        )
        return cur.rowcount == 1

    def mark(self, account_id: str, pk: str, status: str, error: Optional[str] = None) -> None:
        self.conn.execute(
            'UPDATE "FollowerWelcome" SET "status" = %s, "error" = %s, '
            '"sentAt" = CASE WHEN %s = \'SENT\' THEN now() ELSE "sentAt" END '
            'WHERE "instagramAccountId" = %s AND "followerPk" = %s',
            (status, error, status, account_id, pk),
        )


# ─── Instagram ──────────────────────────────────────────────────────────────


class InstagramClient(Protocol):
    user_id: object

    def user_followers_v1_chunk(self, user_id: str, max_amount: int = 0, max_id: str = "", order=None): ...

    def direct_send(self, text: str, user_ids: list = ...): ...


class StopRound(Exception):
    """Instagram pushed back: stop sending for now."""


class NeedsHuman(Exception):
    """Instagram wants a login or a check only a person can do."""


# Exit code for "a person has to log in again". The systemd unit does not
# restart on it: restarting with a dead session only repeats failed calls from
# the server, which is what makes Instagram stricter.
NEEDS_HUMAN_EXIT = 2


def classify_error(error: Exception) -> Exception:
    from instagrapi import exceptions as ig

    if isinstance(error, (ig.ChallengeError, ig.LoginRequired, ig.ClientLoginRequired, ig.AccountSuspended, ig.BadPassword)):
        return NeedsHuman(f"{type(error).__name__}: {error}")
    if isinstance(error, (ig.FeedbackRequired, ig.PleaseWaitFewMinutes, ig.RateLimitError, ig.ClientThrottledError, ig.SentryBlock)):
        return StopRound(f"{type(error).__name__}: {error}")
    return error


def load_client(config: Config):
    from instagrapi import Client

    client = Client()
    # Spread the private API calls out a little, like a person would.
    client.delay_range = [2, 5]
    if not config.session_file.exists():
        log.error("No session at %s. Run login.py first (see README.md).", config.session_file)
        raise SystemExit(NEEDS_HUMAN_EXIT)
    client.load_settings(config.session_file)
    try:
        client.account_info()
    except Exception as error:  # noqa: BLE001
        log.error("The saved Instagram session no longer works (%s). Run login.py again.", type(error).__name__)
        raise SystemExit(NEEDS_HUMAN_EXIT) from error
    return client


# ─── One round ──────────────────────────────────────────────────────────────


@dataclass
class RoundResult:
    baseline: int = 0
    sent: int = 0
    dry_run: int = 0
    failed: int = 0
    waiting: int = 0


def run_round(
    config: Config,
    store: Store,
    client: InstagramClient,
    account_id: str,
    now: Optional[datetime] = None,
    sleep=time.sleep,
) -> RoundResult:
    now = now or datetime.now(timezone.utc)
    result = RoundResult()

    try:
        followers, _ = client.user_followers_v1_chunk(
            str(client.user_id), max_amount=config.fetch_count, order="date_followed_latest"
        )
    except Exception as error:  # noqa: BLE001
        raise classify_error(error) from error

    if not store.has_any(account_id):
        for f in followers:
            if store.insert(account_id, str(f.pk), f.username, "BASELINE"):
                result.baseline += 1
        log.info("First run: recorded %d current followers, greeting nobody", result.baseline)
        return result

    fresh = new_followers(followers, store.known_pks(account_id, (str(f.pk) for f in followers)))
    if not fresh:
        return result

    template = config.message_override or store.greeting_template(account_id)
    if not template:
        log.warning("%d new followers, but there is no active first-DM campaign to greet them with", len(fresh))
        result.waiting = len(fresh)
        return result
    if not within_send_hours(now, config.send_hours, config.tz):
        result.waiting = len(fresh)
        log.info("%d new followers wait for sending hours", len(fresh))
        return result

    allowed = sends_allowed(
        store.sent_in_last_hours(account_id, 1),
        store.sent_in_last_hours(account_id, 24),
        config.max_per_hour,
        config.max_per_day,
    )
    result.waiting = max(0, len(fresh) - allowed)

    for index, f in enumerate(fresh[:allowed]):
        pk, username = str(f.pk), f.username
        if not config.enabled:
            if store.insert(account_id, pk, username, "DRY_RUN"):
                result.dry_run += 1
                log.info("DRY RUN: would greet @%s: %r", username, render_greeting(template, username))
            continue
        # Claimed before sending, so a crash mid-send never greets twice.
        if not store.insert(account_id, pk, username, "PENDING"):
            continue
        try:
            client.direct_send(render_greeting(template, username), user_ids=[int(pk)])
        except Exception as error:  # noqa: BLE001
            classified = classify_error(error)
            store.mark(account_id, pk, "FAILED", f"{type(error).__name__}: {error}"[:500])
            result.failed += 1
            if isinstance(classified, (StopRound, NeedsHuman)):
                raise classified from error
            log.warning("Could not greet @%s: %s", username, error)
            continue
        store.mark(account_id, pk, "SENT")
        result.sent += 1
        log.info("Greeted @%s", username)
        if index < allowed - 1:
            sleep(random.uniform(config.min_gap_s, config.max_gap_s))
    return result


# ─── Main loop ──────────────────────────────────────────────────────────────


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    config = Config.from_env()
    store = Store(config.database_url)
    account_id = store.account_id(config.ig_username)
    client = load_client(config)
    log.info(
        "Watching @%s every %d min (%s, max %d/h, %d/day, %02d-%02dh %s)",
        config.ig_username,
        config.poll_minutes,
        "SENDING" if config.enabled else "dry run",
        config.max_per_hour,
        config.max_per_day,
        config.send_hours[0],
        config.send_hours[1],
        config.tz,
    )

    stopping = False

    def stop(*_args):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    backoff_minutes = 0
    while not stopping:
        try:
            result = run_round(config, store, client, account_id)
            backoff_minutes = 0
            if any(vars(result).values()):
                log.info("Round: %s", vars(result))
        except NeedsHuman as error:
            log.error("Stopping: Instagram needs a person to act (%s). Log in on the phone, then run login.py again.", error)
            sys.exit(NEEDS_HUMAN_EXIT)
        except StopRound as error:
            backoff_minutes = min(max(backoff_minutes * 2, 120), 24 * 60)
            log.warning("Instagram pushed back (%s). Pausing %d minutes.", error, backoff_minutes)
        except Exception:  # noqa: BLE001
            log.exception("Round failed")
        try:
            client.dump_settings(config.session_file)
        except OSError:
            pass
        wait = (backoff_minutes or config.poll_minutes) * 60 * random.uniform(0.85, 1.15)
        end = time.monotonic() + wait
        while not stopping and time.monotonic() < end:
            time.sleep(min(5, end - time.monotonic()))


if __name__ == "__main__":
    main()
