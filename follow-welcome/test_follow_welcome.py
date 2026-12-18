"""
Tests for the follow-welcome bot. The pure helpers always run; the round
itself runs against a real Postgres built from OpenReply's migrations when
TEST_DATABASE_URL is set:

    TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres pytest
"""

import os
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import pytest

import follow_welcome as fw

MIGRATIONS = Path(__file__).resolve().parent.parent / "prisma" / "migrations"
DB = os.environ.get("TEST_DATABASE_URL")
NOON = datetime(2026, 12, 18, 11, 0, tzinfo=timezone.utc)  # 12:00 in Belgrade


@dataclass
class F:
    pk: int
    username: str


class FakeClient:
    user_id = 42

    def __init__(self, followers, fail_on=None):
        self.followers = followers
        self.sent = []
        self.fail_on = fail_on or {}

    def user_followers_v1_chunk(self, user_id, max_amount=0, max_id="", order=None):
        assert order == "date_followed_latest"
        return self.followers[:max_amount], ""

    def direct_send(self, text, user_ids=()):
        error = self.fail_on.get(user_ids[0])
        if error:
            raise error
        self.sent.append((user_ids[0], text))


def test_libpq_url_drops_prisma_params_and_keeps_schema():
    url, schema = fw.libpq_url("postgresql://u:p@h/db?sslmode=require&schema=app&pgbouncer=true")
    assert url == "postgresql://u:p@h/db?sslmode=require"
    assert schema == "app"


def test_greeting_from_campaign_prefers_the_first_question():
    steps = [{"text": "Kako si?", "options": ["Dobro", " ", "Loše"]}, {"text": "x"}]
    assert fw.greeting_from_campaign("ignored", True, steps) == "Kako si?\n\n• Dobro\n• Loše"
    assert fw.greeting_from_campaign("Zdravo {username}", False, []) == "Zdravo {username}"
    assert fw.greeting_from_campaign("  ", False, []) is None


def test_render_greeting():
    assert fw.render_greeting("Zdravo {username}! {link} Vidimo se", "ana") == "Zdravo ana! Vidimo se"


def test_new_followers_oldest_first():
    followers = [F(3, "c"), F(2, "b"), F(1, "a")]
    assert [f.pk for f in fw.new_followers(followers, {"2"})] == [1, 3]


def test_sending_hours_and_caps():
    assert fw.within_send_hours(NOON, (8, 22), "Europe/Belgrade")
    assert not fw.within_send_hours(datetime(2026, 12, 18, 22, 30, tzinfo=timezone.utc), (8, 22), "Europe/Belgrade")
    assert fw.sends_allowed(2, 10, 8, 40) == 6
    assert fw.sends_allowed(2, 39, 8, 40) == 1
    assert fw.sends_allowed(9, 0, 8, 40) == 0


@pytest.fixture
def store():
    if not DB:
        pytest.skip("TEST_DATABASE_URL not set")
    import psycopg

    schema = f"fw_{uuid.uuid4().hex[:8]}"
    admin = psycopg.connect(DB, autocommit=True)
    admin.execute(f'CREATE SCHEMA "{schema}"')
    admin.execute(f'SET search_path TO "{schema}"')
    for d in sorted(p for p in MIGRATIONS.iterdir() if p.is_dir()):
        admin.execute((d / "migration.sql").read_text())
    admin.execute(
        """
        INSERT INTO "User" ("id", "email", "updatedAt") VALUES ('u', 'fw@test.dev', now());
        INSERT INTO "Workspace" ("id", "name", "ownerId", "updatedAt") VALUES ('w', 'W', 'u', now());
        INSERT INTO "InstagramAccount" ("id", "workspaceId", "instagramId", "username", "accessToken", "updatedAt")
          VALUES ('acct', 'w', 'ig', 'DemoShop', 't', now());
        INSERT INTO "Automation" ("id", "workspaceId", "instagramAccountId", "name", "dmMessage", "firstDmTrigger", "flowEnabled", "flowSteps", "updatedAt")
          VALUES ('a1', 'w', 'acct', 'Prva', 'x', true, true, '[{"text": "Zdravo {username}, kako si?", "options": ["Dobro", "Loše"]}]', now());
        """
    )
    sep = "&" if "?" in DB else "?"
    s = fw.Store(f"{DB}{sep}schema={schema}")
    yield s
    s.conn.close()
    admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
    admin.close()


def config(**overrides):
    base = dict(database_url="x", ig_username="demoshop", session_file=Path("s.json"), enabled=True, min_gap_s=0, max_gap_s=0)
    base.update(overrides)
    return fw.Config(**base)


def statuses(store):
    return dict(store.conn.execute('SELECT "username", "status" FROM "FollowerWelcome"').fetchall())


def test_first_run_only_records_followers(store):
    client = FakeClient([F(2, "b"), F(1, "a")])
    result = fw.run_round(config(), store, client, store.account_id("demoshop"), NOON, sleep=lambda _s: None)
    assert result.baseline == 2 and client.sent == []
    assert statuses(store) == {"a": "BASELINE", "b": "BASELINE"}


def test_greets_only_new_followers_once_with_the_first_question(store):
    acct = store.account_id("demoshop")
    fw.run_round(config(), store, FakeClient([F(1, "a")]), acct, NOON, sleep=lambda _s: None)

    client = FakeClient([F(3, "c"), F(2, "b"), F(1, "a")])
    result = fw.run_round(config(), store, client, acct, NOON, sleep=lambda _s: None)
    assert result.sent == 2
    assert client.sent == [
        (2, "Zdravo b, kako si?\n\n• Dobro\n• Loše"),
        (3, "Zdravo c, kako si?\n\n• Dobro\n• Loše"),
    ]
    assert statuses(store)["b"] == "SENT"

    again = FakeClient([F(3, "c"), F(2, "b"), F(1, "a")])
    fw.run_round(config(), store, again, acct, NOON, sleep=lambda _s: None)
    assert again.sent == []


def test_dry_run_sends_nothing(store):
    acct = store.account_id("demoshop")
    fw.run_round(config(), store, FakeClient([F(1, "a")]), acct, NOON, sleep=lambda _s: None)
    client = FakeClient([F(2, "b"), F(1, "a")])
    result = fw.run_round(config(enabled=False), store, client, acct, NOON, sleep=lambda _s: None)
    assert result.dry_run == 1 and client.sent == []
    assert statuses(store)["b"] == "DRY_RUN"


def test_respects_the_hourly_cap_and_sending_hours(store):
    acct = store.account_id("demoshop")
    fw.run_round(config(), store, FakeClient([F(1, "a")]), acct, NOON, sleep=lambda _s: None)
    followers = [F(i, f"u{i}") for i in range(10, 0, -1)]

    night = datetime(2026, 12, 18, 23, 0, tzinfo=timezone.utc)
    client = FakeClient(followers)
    assert fw.run_round(config(), store, client, acct, night, sleep=lambda _s: None).waiting == 9
    assert client.sent == []

    client = FakeClient(followers)
    result = fw.run_round(config(max_per_hour=3), store, client, acct, NOON, sleep=lambda _s: None)
    assert result.sent == 3 and result.waiting == 6


def test_stops_the_round_when_instagram_pushes_back(store):
    from instagrapi.exceptions import FeedbackRequired

    acct = store.account_id("demoshop")
    fw.run_round(config(), store, FakeClient([F(1, "a")]), acct, NOON, sleep=lambda _s: None)
    client = FakeClient([F(3, "c"), F(2, "b"), F(1, "a")], fail_on={2: FeedbackRequired("slow down")})
    with pytest.raises(fw.StopRound):
        fw.run_round(config(), store, client, acct, NOON, sleep=lambda _s: None)
    assert statuses(store)["b"] == "FAILED"
    assert "c" not in statuses(store)


def test_missing_session_stops_without_restart(tmp_path):
    with pytest.raises(SystemExit) as stop:
        fw.load_client(config(session_file=tmp_path / "missing.json"))
    assert stop.value.code == fw.NEEDS_HUMAN_EXIT
