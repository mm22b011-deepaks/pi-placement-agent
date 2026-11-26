"""Extract readable portal content without executable markup or hidden secrets."""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

from .policy import Policy, PolicyError, canonical_url


def soup(html: str) -> BeautifulSoup:
    return BeautifulSoup(html, "html.parser")


def login_form(html: str):
    document = soup(html)
    matches = [f for f in document.find_all("form") if f.select_one('input[type="password"]')]
    if len(matches) != 1:
        return None
    return matches[0]


def page_document(html: str, url: str, policy: Policy) -> dict:
    document = soup(html)
    title = document.title.get_text(" ", strip=True) if document.title else urlsplit(url).path
    links = []
    seen = set()
    for element in document.select("a[href], iframe[src], embed[src], object[data]"):
        href = element.get("href") or element.get("src") or element.get("data")
        if not href or href.startswith(("#", "javascript:", "mailto:", "tel:", "data:")):
            continue
        try:
            target = canonical_url(href, url)
        except PolicyError:
            continue
        if target not in seen:
            links.append({"url": target, "label": element.get_text(" ", strip=True)[:300],
                          "readable": policy.permits(target, url)})
            seen.add(target)
    forms = []
    for f in document.find_all("form"):
        # Names are useful for diagnosing filters; values, hidden inputs and inline JS never leave here.
        fields = [{"name": e.get("name"), "type": e.get("type", e.name)}
                  for e in f.select("input[name],select[name],textarea[name]")
                  if e.get("type", "").lower() not in {"hidden", "password"}]
        forms.append({"method": f.get("method", "get").upper(), "action": f.get("action", "")[:500],
                      "fields": fields, "has_password": bool(f.select_one('input[type="password"]'))})
    scripts = [e.get("src") for e in document.select("script[src]")]
    # Row references from onclick handlers (e.g. getprofileinfo('191') on All Companies), kept as plain ids only.
    row_refs = {}
    for tr in document.find_all("tr"):
        ids = []
        for el in tr.find_all(attrs={"onclick": True}):
            m = re.match(r"\s*getprofileinfo\('(\d{1,9})'\)", el.get("onclick") or "")
            if m and m.group(1) not in ids:
                ids.append(m.group(1))
        if ids:
            row_refs[id(tr)] = ids
    for e in document.select("script,style,noscript,template,input,button,textarea,select,[hidden],[aria-hidden='true']"):
        e.decompose()
    tables, table_refs = [], []
    for table in document.find_all("table"):
        rows, refs = [], []
        for tr in table.find_all("tr"):
            cells = [td.get_text(" ", strip=True) for td in tr.find_all(["th", "td"], recursive=False)]
            if cells:
                rows.append(cells)
                refs.append(row_refs.get(id(tr), []))
        if rows:
            tables.append(rows)
            table_refs.append(refs)
    text = "\n".join(re.sub(r"[ \t]+", " ", line).strip()
                     for line in document.get_text("\n").splitlines() if line.strip())
    return {"url": url, "title": title, "text": text, "links": links, "tables": tables, "table_refs": table_refs,
            "forms": forms, "scripts": scripts, "kind": "html"}
