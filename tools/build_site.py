#!/usr/bin/env python3
"""Generate the static, shareable parts of the site from about.md / press.md.
Run from the repository root after editing the markdown:   python3 tools/build_site.py
Writes: about.txt press.txt music.txt (plain text), news/<slug>/ and works/<slug>/ (one page per item),
        sitemap.xml, feed.xml, humans.txt.   Set SITE to the public address (trailing slash)."""
import re, html, datetime, shutil, os

SITE = "https://ivopa.github.io/ivopa/"   # public address of this site, trailing slash
e = html.escape
today = datetime.date.today().isoformat()
unesc = lambda s: s.replace("\\[", "[").replace("\\]", "]")

def read(p): return open(p, encoding="utf-8").read()
def write(p, s):
    os.makedirs(os.path.dirname(p) or ".", exist_ok=True)
    open(p, "w", encoding="utf-8").write(s)

def slug(s, n=60):
    s = re.sub(r"^\[indistinct voices over PA\] - ", "", unesc(s))
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s[:n].strip("-") or "item"

def parse(md):
    """-> list of (section, label, text, url) for list items, plus the plain lines."""
    sec = lab = ""; items = []
    for l in md.split("\n"):
        if l.startswith("## "): sec, lab = slug(l[3:]), ""
        elif l.startswith("### "): lab = unesc(l[4:]).strip()
        else:
            m = re.match(r"^- (?:\[(.+?)\]\((\S+?)(?: \"[^\"]*\")?\)|(.+))$", l)
            if m: items.append((sec, lab, unesc(m.group(1) or m.group(3)), m.group(2) or ""))
    return items

def plain(md):
    out = []
    for l in md.split("\n"):
        l = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"[image: \1]", l)
        l = re.sub(r"\[((?:\\.|[^\]\\])+)\]\(([^)\s]+)(?: \"[^\"]*\")?\)", lambda m: unesc(m.group(1)) + (" <" + m.group(2) + ">" if not m.group(2).startswith("#") else ""), l)
        if l.startswith("## "): l = "\n" + l[3:].upper()
        elif l.startswith("# "): l = l[2:].upper()
        else: l = re.sub(r"^#{3} ", "", l)
        l = l.replace("\\[", "[").replace("\\]", "]")
        out.append(l)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip() + "\n"

PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} - [indistinct voices over PA]</title>
<meta name="description" content="{desc}">
<link rel="canonical" href="{canon}">
<meta property="og:type" content="website"><meta property="og:title" content="{title}"><meta property="og:description" content="{desc}">
<link rel="stylesheet" href="{up}style/fonts.css">
<style>body{{background:#000;color:#fff;font:400 15px/1.7 'Inter',sans-serif;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}}
main{{max-width:34em;padding:2em}}h1{{font-size:1.1em;letter-spacing:.1em;text-transform:uppercase;margin:0 0 .3em}}p{{margin:.4em 0}}
a{{color:#fff;border-bottom:1px solid #fff;text-decoration:none}}a:focus-visible{{outline:2px solid #fff;outline-offset:3px}}.k{{color:#bbb}}</style>
<script type="application/ld+json">{ld}</script></head>
<body><main><p class="k">{kind}</p><h1>{title}</h1>{body}
<p style="margin-top:2em"><a href="{up}#{back}">&larr; [indistinct voices over PA]</a></p></main></body></html>
"""

about, press = read("about.md"), read("press.md")
write("about.txt", plain(about)); write("press.txt", plain(press))

items = parse(about)
for d in ("news", "works"): shutil.rmtree(d, ignore_errors=True)
pages, seen, music, feed = [], set(), [], []
for sec, lab, text, url in items:
    if sec not in ("news", "works") or url.startswith("#") or (" " not in text.strip() and sec == "works"): continue
    if lab.lower() == "upcoming": continue
    d = re.match(r"(\d\d)/(\d\d)/(\d\d) : (.*)", text)
    when = datetime.date(2000 + int(d.group(3)), int(d.group(2)), int(d.group(1))) if d else None
    title = d.group(4) if d else text
    s = (when.isoformat() + "-" if when else "") + slug(title); base = s; i = 2
    while (sec, s) in seen: s = f"{base}-{i}"; i += 1
    seen.add((sec, s))
    path = f"{sec}/{s}/"
    kind = (when.strftime("%d %b %Y") + " · " if when else "") + (lab.lstrip("/") or sec)
    body = f'<p><a href="{e(url)}" rel="noopener noreferrer" target="_blank">{e(url.split("//",1)[-1][:70])}</a></p>' if url else '<p class="k">no link</p>'
    ld = '{"@context":"https://schema.org","@type":"%s","name":"%s"%s%s}' % (
        "Event" if sec == "news" else ("MusicAlbum" if "release" in lab else "CreativeWork"),
        e(unesc(title)).replace('"', "'"), (',"startDate":"%s"' % when.isoformat()) if when else "", (',"url":"%s"' % url) if url else "")
    write(path + "index.html", PAGE.format(title=e(unesc(title)), desc=e(unesc(title)) + " - " + e(kind), canon=SITE + path, up="../../", kind=e(kind), body=body, ld=ld, back="about"))
    pages.append(path)
    if sec == "works": music.append((lab, text, url, SITE + path))
    else: feed.append((when, title, SITE + path))

lines = ["[indistinct voices over PA] - works", ""]; cur = None
for lab, text, url, page in music:
    if lab != cur: lines += ["", lab]; cur = lab
    lines.append(f"  {text}\n    {url}\n    {page}")
write("music.txt", "\n".join(lines).strip() + "\n")

feed.sort(key=lambda x: x[0] or datetime.date.min, reverse=True)
f = ['<?xml version="1.0" encoding="utf-8"?>', '<feed xmlns="http://www.w3.org/2005/Atom">', '<title>[indistinct voices over PA] - news</title>',
     f'<link href="{SITE}feed.xml" rel="self"/><link href="{SITE}"/>', f'<id>{SITE}</id><updated>{today}T00:00:00Z</updated>', '<author><name>[indistinct voices over PA]</name></author>']
for when, title, url in feed:
    f += ["<entry>", f"<title>{e(unesc(title))}</title>", f'<link href="{url}"/>', f"<id>{url}</id>", f"<updated>{(when or datetime.date.today()).isoformat()}T00:00:00Z</updated>", "</entry>"]
write("feed.xml", "\n".join(f + ["</feed>"]) + "\n")
write("sitemap.xml", '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      "".join(f"<url><loc>{SITE}{p}</loc><lastmod>{today}</lastmod></url>\n" for p in [""] + ["about.txt", "press.txt", "music.txt"] + pages) + "</urlset>\n")
write("humans.txt", "/* the site */\nThe repository root is the current site; archive/v1 (plain page), archive/v2 (rooms), archive/ir and archive/room4 are kept for the record. C'est du bricolage, assumed.\nHand-written HTML, CSS and JS. No build step for the site itself (tools/build_site.py only writes the static pages and text files).\nMedia are streamed from a self-hosted Nextcloud. No cookies, no trackers.\nLast generated: " + today + "\n")
print(len(pages), "item pages;", len(music), "works;", len(feed), "news")
