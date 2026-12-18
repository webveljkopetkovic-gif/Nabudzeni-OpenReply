"""
One-time login for the follow-welcome bot. Run it on a computer the account
already uses (best: the same network as the phone), not on the server:

    python login.py instagram_username

It asks for the password and, if Instagram wants one, the 2FA or checkpoint
code, then saves the session to session.json. The password is never stored.
session.json is a full key to the account: keep it out of git and chats, and
copy it to the server only (see README.md).
"""

import getpass
import sys
from pathlib import Path

from instagrapi import Client
from instagrapi.exceptions import TwoFactorRequired


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("Usage: python login.py <instagram_username> [session.json]")
    username = sys.argv[1].lstrip("@")
    out = Path(sys.argv[2] if len(sys.argv) > 2 else "session.json")

    client = Client()
    client.delay_range = [1, 3]
    client.challenge_code_handler = lambda _user, choice: input(
        f"Instagram sent a security code ({choice}). Enter it: "
    ).strip()

    password = getpass.getpass(f"Password for @{username} (not saved): ")
    try:
        client.login(username, password)
    except TwoFactorRequired:
        code = input("2FA code from the authenticator app or SMS: ").strip()
        client.login(username, password, verification_code=code)

    client.dump_settings(out)
    print(f"Logged in as @{client.username}. Session saved to {out.resolve()}")
    print("Keep this file private. Anyone with it can use the account.")


if __name__ == "__main__":
    main()
