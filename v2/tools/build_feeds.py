#!/usr/bin/env python3
"""Regenerate sitemap.xml and feed.xml from about.md (the "past" list under "## news").
Run from v2/ after editing about.md:  python3 tools/build_feeds.py
Set SITE to the public address of the site (with trailing slash)."""
import re, datetime, html
SITE = "https://example.org/"   # TODO: replace with the real public address
md = open("about.md", encoding="utf-8").read()
news = re.search(r"^## news\n(.*?)(?=^## )", md, re.S | re.M).group(1)
items = []
for m in re.finditer(r"^- (?:\[(.+?)\]\((\S+?)\)|(.+))$", news, re.M):
    text, url = (m.group(1) or m.group(3)), (m.group(2) or SITE + "#about")
    if url.startswith("#"): continue
    d = re.match(r"(\d\d)/(\d\d)/(\d\d) : ", text)
    when = datetime.date(2000 + int(d.group(3)), int(d.group(2)), int(d.group(1))) if d else None
    items.append((when, re.sub(r"^\d\d/\d\d/\d\d : ", "", text.replace("\\[", "[").replace("\\]", "]")), url))
today = datetime.date.today().isoformat()
e = html.escape
feed = ['<?xml version="1.0" encoding="utf-8"?>', '<feed xmlns="http://www.w3.org/2005/Atom">',
        '<title>[indistinct voices over PA] - news</title>', f'<link href="{SITE}feed.xml" rel="self"/>', f'<link href="{SITE}"/>',
        f'<id>{SITE}</id>', f'<updated>{today}T00:00:00Z</updated>', '<author><name>[indistinct voices over PA]</name></author>']
for when, title, url in items:
    day = (when or datetime.date.today()).isoformat()
    feed += ['<entry>', f'<title>{e(title)}</title>', f'<link href="{e(url)}"/>', f'<id>{e(url)}</id>', f'<updated>{day}T00:00:00Z</updated>', '</entry>']
feed.append('</feed>')
open("feed.xml", "w", encoding="utf-8").write("\n".join(feed) + "\n")
urls = [SITE]   # hash routes are not separate pages for crawlers
sm = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
sm += [f"<url><loc>{e(u)}</loc><lastmod>{today}</lastmod></url>" for u in urls] + ["</urlset>"]
open("sitemap.xml", "w", encoding="utf-8").write("\n".join(sm) + "\n")
print(len(items), "news items;", len(urls), "urls")
