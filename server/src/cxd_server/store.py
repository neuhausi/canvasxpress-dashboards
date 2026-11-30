"""Dashboard persistence store (SQLite), mirroring the ``canvasxpress-connectors``
store patterns: PBKDF2-salted passwords (never stored in plaintext), per-owner
isolation, and a single-file SQLite backend that swaps cleanly for Postgres.

Two tables:

  users        -- who can log in (username + salted PBKDF2 hash)
  dashboards   -- each owner's saved specs, one row per (owner, dashboard id),
                  with a visibility flag and an unguessable share token.

Dashboard specs are **not secrets** (they describe layout + data *references*, not
credentials — those stay in connectors), so the spec body is stored as plain JSON
text; only the share token is a generated secret. This keeps the store
dependency-light (stdlib only).
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import threading
from typing import List, Optional

_PBKDF2_ROUNDS = 200_000


def hash_password(password: str, salt: Optional[bytes] = None):
    """Return ``(salt, digest)`` for a password using PBKDF2-HMAC-SHA256."""
    salt = salt or os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, _PBKDF2_ROUNDS)
    return salt, digest


def verify_password(password: str, salt: bytes, expected: bytes) -> bool:
    """Constant-time check of ``password`` against a stored ``(salt, expected)``."""
    _, digest = hash_password(password, salt)
    return secrets.compare_digest(digest, expected)


class DashboardStore:
    """Owner-isolated store for users and dashboard specs."""

    def __init__(self, db_path: str):
        self.db_path = db_path          # the audit log keeps its table in the same file
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                username  TEXT PRIMARY KEY,
                salt      BLOB NOT NULL,
                pw_hash   BLOB NOT NULL,
                is_admin  INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS dashboards (
                owner       TEXT NOT NULL,
                id          TEXT NOT NULL,
                title       TEXT,
                spec        TEXT NOT NULL,
                visibility  TEXT NOT NULL DEFAULT 'private',
                share_token TEXT UNIQUE,
                locked      INTEGER NOT NULL DEFAULT 0,
                updated_at  TEXT NOT NULL,
                PRIMARY KEY (owner, id)
            );
            CREATE TABLE IF NOT EXISTS comments (
                comment_id   TEXT PRIMARY KEY,
                owner        TEXT NOT NULL,   -- dashboard owner
                dashboard_id TEXT NOT NULL,   -- dashboard id
                panel_id     TEXT,            -- optional panel anchor
                parent_id    TEXT,            -- optional thread parent
                author       TEXT NOT NULL,   -- the commenting user
                body         TEXT NOT NULL,
                mentions     TEXT,            -- JSON array of @mentioned usernames
                created_at   TEXT NOT NULL,
                resolved_at  TEXT,
                resolved_by  TEXT
            );
            CREATE INDEX IF NOT EXISTS comments_board
                ON comments (owner, dashboard_id, created_at);
            CREATE TABLE IF NOT EXISTS asks (
                ask_id       TEXT PRIMARY KEY,
                owner        TEXT NOT NULL,   -- dashboard owner
                dashboard_id TEXT NOT NULL,   -- dashboard id
                author       TEXT NOT NULL,   -- who asked
                question     TEXT NOT NULL,
                answer       TEXT,
                used         TEXT,            -- JSON: the tool calls behind the answer
                created_at   TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS asks_board
                ON asks (owner, dashboard_id, created_at);
            CREATE TABLE IF NOT EXISTS api_tokens (
                id           TEXT PRIMARY KEY,
                username     TEXT NOT NULL,   -- the user the token acts as
                token_hash   TEXT NOT NULL UNIQUE,  -- sha256 of the plaintext; the token itself is never stored
                label        TEXT,
                created_at   TEXT NOT NULL,
                last_used_at TEXT,
                revoked_at   TEXT
            );
            CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens (username);
            """
        )
        # Migrate DBs created before is_admin existed (no-op if already present).
        try:
            self._conn.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
        except sqlite3.OperationalError:
            pass
        # Migrate DBs created before the dashboards.locked column existed.
        try:
            self._conn.execute("ALTER TABLE dashboards ADD COLUMN locked INTEGER NOT NULL DEFAULT 0")
        except sqlite3.OperationalError:
            pass
        self._conn.commit()

    # ---- users ----
    def create_user(self, username: str, password: str, is_admin: bool = False) -> bool:
        """Create a user; returns False if the username is already taken.

        :param is_admin: Persist the user as an admin (used for first-user
            bootstrap; on top of any ``CXD_ADMINS`` config).
        """
        salt, digest = hash_password(password)
        try:
            with self._lock:
                self._conn.execute(
                    "INSERT INTO users (username, salt, pw_hash, is_admin) VALUES (?, ?, ?, ?)",
                    (username, salt, digest, 1 if is_admin else 0),
                )
                self._conn.commit()
            return True
        except sqlite3.IntegrityError:
            # The failed INSERT leaves the implicit transaction (and the database
            # write lock) open; release it, or every other connection to this
            # file — another worker, the audit log — blocks until it times out.
            self._conn.rollback()
            return False

    def is_admin(self, username: str) -> bool:
        """Return True if the user is persisted as an admin (the is_admin flag)."""
        with self._lock:
            row = self._conn.execute(
                "SELECT is_admin FROM users WHERE username = ?", (username,)
            ).fetchone()
        return bool(row) and bool(row[0])

    def check_user(self, username: str, password: str) -> bool:
        """Return True when the username/password pair is valid."""
        with self._lock:
            row = self._conn.execute(
                "SELECT salt, pw_hash FROM users WHERE username = ?", (username,)
            ).fetchone()
        return bool(row) and verify_password(password, row[0], row[1])

    def list_users(self) -> List[str]:
        """Return all usernames (sorted). Admin use — no secrets are exposed."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT username FROM users ORDER BY username"
            ).fetchall()
        return [r[0] for r in rows]

    def set_password(self, username: str, password: str) -> bool:
        """Reset a user's password. Returns False if the user doesn't exist."""
        salt, digest = hash_password(password)
        with self._lock:
            cur = self._conn.execute(
                "UPDATE users SET salt = ?, pw_hash = ? WHERE username = ?",
                (salt, digest, username),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def set_admin(self, username: str, is_admin: bool) -> bool:
        """Grant or revoke a user's admin flag. False if the user doesn't exist."""
        with self._lock:
            cur = self._conn.execute(
                "UPDATE users SET is_admin = ? WHERE username = ?",
                (1 if is_admin else 0, username),
            )
            self._conn.commit()
            return cur.rowcount > 0

    # ---- native-client API tokens (per-user bearer tokens for the iOS app) ----
    @staticmethod
    def _token_hash(token: str) -> str:
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def create_token(self, username: str, label: Optional[str] = None):
        """Mint a per-user bearer token. Returns ``(token_id, plaintext)``; only the hash is stored,
        so the plaintext is returned exactly once and is unrecoverable afterwards."""
        from datetime import datetime, timezone
        token_id = secrets.token_urlsafe(9)
        plaintext = "cxdt_" + secrets.token_urlsafe(32)
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self._conn.execute(
                "INSERT INTO api_tokens (id, username, token_hash, label, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (token_id, username, self._token_hash(plaintext), label, now),
            )
            self._conn.commit()
        return token_id, plaintext

    def user_for_token(self, token: Optional[str]) -> Optional[str]:
        """The username a live (non-revoked) token acts as, or None. Updates ``last_used_at``."""
        if not token:
            return None
        from datetime import datetime, timezone
        token_hash = self._token_hash(token)
        with self._lock:
            row = self._conn.execute(
                "SELECT id, username FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL",
                (token_hash,),
            ).fetchone()
            if not row:
                return None
            self._conn.execute("UPDATE api_tokens SET last_used_at = ? WHERE id = ?",
                               (datetime.now(timezone.utc).isoformat(), row[0]))
            self._conn.commit()
        return row[1]

    def revoke_token(self, username: str, token_id: str) -> bool:
        """Revoke one of the user's own tokens. False if it is not theirs or already revoked."""
        from datetime import datetime, timezone
        with self._lock:
            cur = self._conn.execute(
                "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND username = ? "
                "AND revoked_at IS NULL",
                (datetime.now(timezone.utc).isoformat(), token_id, username),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def list_tokens(self, username: str) -> List[dict]:
        """The user's tokens (never the plaintext), newest first, including revoked ones."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, label, created_at, last_used_at, revoked_at FROM api_tokens "
                "WHERE username = ? ORDER BY created_at DESC",
                (username,),
            ).fetchall()
        return [{"id": r[0], "label": r[1], "created_at": r[2], "last_used_at": r[3],
                 "revoked_at": r[4]} for r in rows]

    def delete_user(self, username: str) -> bool:
        """Delete a user, their dashboards, and the comments and Ask history on
        those dashboards, in one transaction. False if user is absent. (Comments
        they wrote on OTHER people's dashboards stay: they are part of those
        discussions.)"""
        with self._lock:
            try:
                cur = self._conn.execute(
                    "DELETE FROM users WHERE username = ?", (username,)
                )
                for table in ("dashboards", "comments", "asks"):
                    self._conn.execute("DELETE FROM %s WHERE owner = ?" % table, (username,))
                # Native-client API tokens the user owns (keyed on username, not owner).
                self._conn.execute("DELETE FROM api_tokens WHERE username = ?", (username,))
                self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise
            return cur.rowcount > 0

    # ---- dashboards ----
    def save_dashboard(self, owner: str, spec: dict, updated_at: str) -> dict:
        """Insert or update a dashboard, keyed by ``(owner, spec['id'])``.

        A save preserves any existing visibility/share_token so re-saving a spec
        does not silently unshare it. Returns the stored summary row.
        """
        dashboard_id = spec.get("id")
        if not dashboard_id:
            raise ValueError("spec.id is required")
        title = spec.get("title")
        spec_json = json.dumps(spec)
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO dashboards (owner, id, title, spec, visibility, share_token, updated_at)
                VALUES (?, ?, ?, ?, 'private', NULL, ?)
                ON CONFLICT(owner, id) DO UPDATE SET
                    title=excluded.title, spec=excluded.spec, updated_at=excluded.updated_at
                """,
                (owner, dashboard_id, title, spec_json, updated_at),
            )
            self._conn.commit()
        return self.get_summary(owner, dashboard_id)

    def list_dashboards(self, owner: str) -> List[dict]:
        """List an owner's dashboards (summaries, newest first)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, title, visibility, share_token, locked, updated_at "
                "FROM dashboards WHERE owner = ? ORDER BY updated_at DESC",
                (owner,),
            ).fetchall()
        return [self._summary_row(r) for r in rows]

    def get_summary(self, owner: str, dashboard_id: str) -> Optional[dict]:
        """Return an owner's dashboard summary (no spec body), or None."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, title, visibility, share_token, locked, updated_at "
                "FROM dashboards WHERE owner = ? AND id = ?",
                (owner, dashboard_id),
            ).fetchone()
        return self._summary_row(row) if row else None

    def get_dashboard(self, owner: str, dashboard_id: str) -> Optional[dict]:
        """Return an owner's full dashboard spec, or None (owner-scoped)."""
        with self._lock:
            row = self._conn.execute(
                "SELECT spec FROM dashboards WHERE owner = ? AND id = ?",
                (owner, dashboard_id),
            ).fetchone()
        return json.loads(row[0]) if row else None

    def is_locked(self, owner: str, dashboard_id: str) -> bool:
        """Return True if the dashboard is locked (protected from deletion)."""
        with self._lock:
            row = self._conn.execute(
                "SELECT locked FROM dashboards WHERE owner = ? AND id = ?",
                (owner, dashboard_id),
            ).fetchone()
        return bool(row) and bool(row[0])

    def set_locked(self, owner: str, dashboard_id: str, locked: bool) -> Optional[dict]:
        """Mark a dashboard locked/unlocked. Locked dashboards cannot be deleted
        via the API except by an admin. Returns the updated summary, or None."""
        if self.get_summary(owner, dashboard_id) is None:
            return None
        with self._lock:
            self._conn.execute(
                "UPDATE dashboards SET locked = ? WHERE owner = ? AND id = ?",
                (1 if locked else 0, owner, dashboard_id),
            )
            self._conn.commit()
        return self.get_summary(owner, dashboard_id)

    def delete_dashboard(self, owner: str, dashboard_id: str) -> None:
        """Delete an owner's dashboard (no-op if absent).

        Lock enforcement lives in the API layer (see ``is_locked``): this method
        deletes unconditionally so an admin override can still remove a locked row.
        """
        with self._lock:
            self._conn.execute(
                "DELETE FROM dashboards WHERE owner = ? AND id = ?", (owner, dashboard_id)
            )
            self._conn.commit()

    def purge_dashboard(self, owner: str, dashboard_id: str) -> None:
        """Delete a dashboard together with its comments and Ask history in ONE
        transaction: all gone or none (no stale comments to leak into a dashboard
        later re-created under the same id)."""
        with self._lock:
            try:
                for table, column in (("dashboards", "id"), ("comments", "dashboard_id"),
                                      ("asks", "dashboard_id")):
                    self._conn.execute("DELETE FROM %s WHERE owner = ? AND %s = ?" % (table, column),
                                       (owner, dashboard_id))
                self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise

    # ---- sharing ----
    def set_visibility(self, owner: str, dashboard_id: str, visibility: str) -> Optional[dict]:
        """Set a dashboard's visibility and manage its share token.

        ``public`` / ``auth`` mint a share token if absent; ``private`` clears it.
        Returns the updated summary, or None if the dashboard doesn't exist.
        """
        if visibility not in ("private", "public", "auth"):
            raise ValueError("visibility must be 'private', 'public', or 'auth'")
        if self.get_summary(owner, dashboard_id) is None:
            return None
        with self._lock:
            if visibility == "private":
                self._conn.execute(
                    "UPDATE dashboards SET visibility='private', share_token=NULL "
                    "WHERE owner = ? AND id = ?",
                    (owner, dashboard_id),
                )
            else:
                token = self._ensure_token(owner, dashboard_id)
                self._conn.execute(
                    "UPDATE dashboards SET visibility=?, share_token=? WHERE owner = ? AND id = ?",
                    (visibility, token, owner, dashboard_id),
                )
            self._conn.commit()
        return self.get_summary(owner, dashboard_id)

    def get_shared(self, token: str) -> Optional[dict]:
        """Resolve a share token to ``{spec, visibility, owner}`` or None.

        Returns for both ``public`` and ``auth`` visibilities; the caller enforces
        whether the viewer must be logged in.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT spec, visibility, owner FROM dashboards WHERE share_token = ?",
                (token,),
            ).fetchone()
        if not row:
            return None
        return {"spec": json.loads(row[0]), "visibility": row[1], "owner": row[2]}

    # ---- helpers ----
    def _ensure_token(self, owner: str, dashboard_id: str) -> str:
        """Return the existing share token or a freshly generated one.

        Assumes the store lock is already held.
        """
        row = self._conn.execute(
            "SELECT share_token FROM dashboards WHERE owner = ? AND id = ?",
            (owner, dashboard_id),
        ).fetchone()
        if row and row[0]:
            return row[0]
        return secrets.token_urlsafe(24)

    @staticmethod
    def _summary_row(row) -> dict:
        """Map a summary SELECT row to a dict."""
        return {
            "id": row[0],
            "title": row[1],
            "visibility": row[2],
            "share_token": row[3],
            "locked": bool(row[4]),
            "updated_at": row[5],
        }

    # ---- comments (collaboration: viewer threads + @mentions) ----
    _COMMENT_COLS = ("comment_id", "owner", "dashboard_id", "panel_id", "parent_id",
                     "author", "body", "mentions", "created_at", "resolved_at", "resolved_by")

    @classmethod
    def _comment_row(cls, row) -> dict:
        """Map a comments SELECT row (``_COMMENT_COLS`` order) to a dict, parsing
        the JSON ``mentions`` list and the resolved flag."""
        d = dict(zip(cls._COMMENT_COLS, row))
        d["mentions"] = json.loads(d["mentions"]) if d["mentions"] else []
        d["resolved"] = d["resolved_at"] is not None
        return d

    def add_comment(self, owner: str, dashboard_id: str, author: str, body: str,
                    created_at: str, panel_id: Optional[str] = None,
                    parent_id: Optional[str] = None,
                    mentions: Optional[List[str]] = None) -> dict:
        """Insert a comment (or threaded reply) on a dashboard and return it.

        :param owner: The dashboard's owner.
        :param dashboard_id: The dashboard id.
        :param author: The commenting user.
        :param body: The comment text.
        :param created_at: ISO timestamp.
        :param panel_id: Optional panel the comment is anchored to.
        :param parent_id: Optional parent comment id (a threaded reply).
        :param mentions: Usernames @mentioned in the body.
        :returns: The stored comment as a dict.
        """
        comment_id = secrets.token_urlsafe(12)
        mentions_json = json.dumps(list(mentions)) if mentions else None
        with self._lock:
            self._conn.execute(
                "INSERT INTO comments (comment_id, owner, dashboard_id, panel_id, parent_id, "
                "author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (comment_id, owner, dashboard_id, panel_id, parent_id,
                 author, body, mentions_json, created_at),
            )
            self._conn.commit()
        return self.get_comment(comment_id)

    def list_comments(self, owner: str, dashboard_id: str) -> List[dict]:
        """Every comment on a dashboard, oldest first (the API threads them)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT " + ", ".join(self._COMMENT_COLS) + " FROM comments "
                "WHERE owner = ? AND dashboard_id = ? ORDER BY created_at ASC, comment_id ASC",
                (owner, dashboard_id),
            ).fetchall()
        return [self._comment_row(r) for r in rows]

    def get_comment(self, comment_id: str) -> Optional[dict]:
        """One comment by id, or None."""
        with self._lock:
            row = self._conn.execute(
                "SELECT " + ", ".join(self._COMMENT_COLS) + " FROM comments WHERE comment_id = ?",
                (comment_id,),
            ).fetchone()
        return self._comment_row(row) if row else None

    def resolve_comment(self, comment_id: str, resolved_by: str, when: str,
                        resolved: bool = True) -> Optional[dict]:
        """Mark a comment resolved (or reopen it). Returns the updated comment, or
        None if it does not exist."""
        if self.get_comment(comment_id) is None:
            return None
        with self._lock:
            if resolved:
                self._conn.execute(
                    "UPDATE comments SET resolved_at = ?, resolved_by = ? WHERE comment_id = ?",
                    (when, resolved_by, comment_id),
                )
            else:
                self._conn.execute(
                    "UPDATE comments SET resolved_at = NULL, resolved_by = NULL WHERE comment_id = ?",
                    (comment_id,),
                )
            self._conn.commit()
        return self.get_comment(comment_id)

    def delete_comment(self, comment_id: str) -> bool:
        """Delete a comment and any replies that point at it. Returns True if the
        comment existed."""
        with self._lock:
            cur = self._conn.execute("DELETE FROM comments WHERE comment_id = ? OR parent_id = ?",
                                     (comment_id, comment_id))
            self._conn.commit()
            return cur.rowcount > 0

    def delete_dashboard_comments(self, owner: str, dashboard_id: str) -> None:
        """Drop every comment on a dashboard (called when the dashboard is deleted)."""
        with self._lock:
            self._conn.execute("DELETE FROM comments WHERE owner = ? AND dashboard_id = ?",
                               (owner, dashboard_id))
            self._conn.commit()

    # ---- view-time Q&A history (asks persist per dashboard) ----
    _ASK_COLS = ("ask_id", "owner", "dashboard_id", "author", "question",
                 "answer", "used", "created_at")

    @classmethod
    def _ask_row(cls, row) -> dict:
        """Map an asks SELECT row (``_ASK_COLS`` order) to a dict, parsing ``used``."""
        d = dict(zip(cls._ASK_COLS, row))
        d["used"] = json.loads(d["used"]) if d["used"] else []
        return d

    def add_ask(self, owner: str, dashboard_id: str, author: str, question: str,
                answer: str, used, created_at: str) -> dict:
        """Record an answered question on a dashboard and return it.

        :param owner: The dashboard's owner.
        :param dashboard_id: The dashboard id.
        :param author: Who asked.
        :param question: The question text.
        :param answer: The computed answer.
        :param used: The tool calls behind the answer (JSON-serializable).
        :param created_at: ISO timestamp.
        :returns: The stored ask as a dict.
        """
        ask_id = secrets.token_urlsafe(12)
        with self._lock:
            self._conn.execute(
                "INSERT INTO asks (ask_id, owner, dashboard_id, author, question, answer, used, "
                "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (ask_id, owner, dashboard_id, author, question, answer,
                 json.dumps(used) if used else None, created_at),
            )
            self._conn.commit()
        return self.get_ask(ask_id)

    def get_ask(self, ask_id: str) -> Optional[dict]:
        """One ask by id, or None."""
        with self._lock:
            row = self._conn.execute(
                "SELECT " + ", ".join(self._ASK_COLS) + " FROM asks WHERE ask_id = ?",
                (ask_id,),
            ).fetchone()
        return self._ask_row(row) if row else None

    def list_asks(self, owner: str, dashboard_id: str, limit: int = 50) -> List[dict]:
        """The most recent asks on a dashboard, newest first."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT " + ", ".join(self._ASK_COLS) + " FROM asks "
                "WHERE owner = ? AND dashboard_id = ? ORDER BY created_at DESC, ask_id DESC LIMIT ?",
                (owner, dashboard_id, int(limit)),
            ).fetchall()
        return [self._ask_row(r) for r in rows]

    def delete_ask(self, ask_id: str) -> bool:
        """Delete one ask. Returns True if it existed."""
        with self._lock:
            cur = self._conn.execute("DELETE FROM asks WHERE ask_id = ?", (ask_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def delete_dashboard_asks(self, owner: str, dashboard_id: str) -> None:
        """Drop every ask on a dashboard (called when the dashboard is deleted)."""
        with self._lock:
            self._conn.execute("DELETE FROM asks WHERE owner = ? AND dashboard_id = ?",
                               (owner, dashboard_id))
            self._conn.commit()
