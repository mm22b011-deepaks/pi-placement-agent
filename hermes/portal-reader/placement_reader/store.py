"""Private local cache, FTS search, and bounded results for agents."""

from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path

from .policy import PortalError, ROOT

DEFAULT_STATE = ROOT / ".state"


class Store:
    def __init__(self, state_dir: Path = DEFAULT_STATE):
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(state_dir, 0o700)
        path = state_dir / "portal.sqlite3"
        fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        os.chmod(path, 0o600)
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS pages (
                url TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL,
                document TEXT NOT NULL, fetched_at REAL NOT NULL
            );
            CREATE VIRTUAL TABLE IF NOT EXISTS page_search USING fts5(url UNINDEXED, title, text);
            CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)

    def close(self):
        self.db.close()

    def put(self, document: dict):
        now = time.time()
        with self.db:
            self.db.execute("DELETE FROM page_search WHERE url=?", (document["url"],))
            self.db.execute("INSERT INTO page_search(url,title,text) VALUES (?,?,?)",
                            (document["url"], document["title"], document["text"]))
            self.db.execute("INSERT OR REPLACE INTO pages VALUES (?,?,?,?,?)",
                            (document["url"], document["title"], document["text"], json.dumps(document), now))

    def get(self, url: str) -> dict | None:
        row = self.db.execute("SELECT document,fetched_at FROM pages WHERE url=?", (url,)).fetchone()
        if row is None:
            return None
        return {**json.loads(row["document"]), "fetched_at": row["fetched_at"]}

    def pages(self, limit: int = 30, offset: int = 0) -> dict:
        total = self.db.execute("SELECT count(*) FROM pages").fetchone()[0]
        rows = self.db.execute("SELECT url,title,fetched_at,length(text) AS characters FROM pages ORDER BY url LIMIT ? OFFSET ?",
                               (limit, offset)).fetchall()
        return {"total": total, "offset": offset, "items": [dict(r) for r in rows]}

    def search(self, query: str, limit: int = 20, offset: int = 0) -> dict:
        words = query.split()
        if not words or len(query) > 1000:
            raise PortalError("Search must contain 1 to 1000 characters.")
        # Literal words, AND semantics: portal content and user text cannot inject FTS syntax.
        expression = " AND ".join('"' + word.replace('"', '""') + '"' for word in words)
        rows = self.db.execute("""SELECT p.url,p.title,p.fetched_at,
            snippet(page_search,2,'[',']',' … ',32) AS excerpt
            FROM page_search JOIN pages p ON p.url=page_search.url
            WHERE page_search MATCH ? ORDER BY rank LIMIT ? OFFSET ?""", (expression, limit, offset)).fetchall()
        return {"query": query, "offset": offset, "items": [dict(r) for r in rows], "source": "local cache"}

    def meta(self, key: str, value=None):
        if value is not None:
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO metadata VALUES (?,?)", (key, json.dumps(value)))
            return value
        row = self.db.execute("SELECT value FROM metadata WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None
