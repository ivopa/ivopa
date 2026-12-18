# [indistinct voices over PA]

> archive note : source known

this repository holds the website of **[indistinct voices over PA]** (ivopa),
an audiovisual project by Mourad Bncr.

it is kept here for archival purposes. the project is private; the site is public, the repository is a record. if you found it, you are welcome to look around.

---

## what the site is

a small, dark, sans-serif place. one page, a few rooms:

```
about      bio, epk, news, works, contact
radio      ivopa_radio : a continuous audio stream with live visualizers
tv         ivopa_tv    : a continuous video stream, crossfaded, with a glitch layer
gallery    ivopa_gallery : photographs, with depth and parallax treatments
```

radio and tv run in a persistent frame: reading the about section never
interrupts the stream, which docks into a small play bar. the credits sit
behind a dotted cube at the bottom of every page.

## how it is made

**self-hosted first.** the music, videos, photographs and the texts behind
the "about" buttons are not uploaded to a platform. they live on a personal
[nextcloud](https://nextcloud.com) instance and are read directly by the
browser, through public shares (webdav). adding a track, a video or a photo
to a folder is enough to put it on air. nothing is tracked, nothing is sold,
there is no analytics.

**minimal by intent.** plain html, css and javascript. no framework, no
build step, no bundler. the visuals are drawn on canvas and webgl.
one typeface, served from here like everything else: no third-party
requests on load. black, white, thin rules, 4px corners.

**light on the visitor.** stations draw at 10 fps when docked or idle and at
a capped resolution on phones; on mobile data the next track or video is
buffered only near the end of the current one; the gallery loads scaled
previews on phones and remembers its depth maps; the icon font holds two
glyphs.

**in the browser, on the visitor's machine.**
- radio: loudness normalisation, spectrum, bpm and six monochrome
  visualizers drawn from the live signal. it opens on the transmission (the
  text behind the about button, typed out once), then settles on the flow
  field. the others: ridges with the stereo goniometer under them, an
  isometric height map of the last 14 seconds (spectrograph), the queue as
  a departures board, and the data log.
- tv: two decks crossfading, loudness matching, low-resolution mode,
  glitch slices driven by the soundtrack.
- gallery: depth maps estimated locally with a small open model, stored in
  the browser so a photo is only measured once; a depth view and an
  auto-parallax view are built on them.
- the "about" texts (`radio.md`, `tv.md`) are received like a teleprinter, once.

**accessible where it can be.** keyboard shortcuts for everything, visible
focus, labelled controls, large touch targets on phones, no text under 11px,
and no inverted flashes or motion for visitors who ask their system for
reduced motion.

## versions (a confession)

there is no real versioning here, just folders side by side, because the
project is not mature enough for tags and releases yet. so, honestly:

- the repository root: the current site. v3 in everything but name: the
  rooms, plus an attempt to talk to robots — one static page per work and per
  event, plain-text versions of about / press / works, a sitemap, an atom feed,
  json-ld. same site, more doors.
- `archive/v1/`: the plain page, kept as it was back in 2025.
- `archive/v2/`: introduces the rooms (radio, tv, gallery, about).
- `archive/ir/`: an impulse-response study.
- `archive/room4/`: an old webgl experiment.

on bricole. if you are reading this later: the root is the one to trust,
the folders under archive/ are there for the record.

## layout of the repository

```
.                      the current site, served from here
  index.html           home, about, menus, play bar, footer
  radio.html           ivopa_radio
  tv.html              ivopa_tv
  gallery.html         ivopa_gallery
  script/              one script per page, the shell that keeps stations alive,
                       station_common.js (shared by radio and tv), and small helpers
  style/               main.css (template), shell.css (page), style.css (stations),
                       fonts/inter (self-hosted woff2)
  images/              the few images the page itself uses
  about.md, press.md   source of the about / press texts
  about.txt, press.txt plain-text versions, linked as alternates
  music.txt            plain-text list of works
  feed.xml, sitemap.xml, humans.txt
  news/, works/        one static page per event / per release
  tools/build_site.py  regenerates the text files, static pages and feeds
archive/v1/            the plain page, as it was
archive/v2/            the rooms-era snapshot
archive/ir/, room4/    old experiments, not served
```

## running it

it is a static site: any web server will do. serve the repository root.

```
python3 -m http.server
```

one constraint: the nextcloud server only answers pages served from its own
domain. elsewhere (a local server, github pages) the pages load but the
stations stay on "press to power on" and the gallery cannot list its photos,
unless the server is set to allow that origin. this is a feature of keeping
the media at home, not a bug.

## caching

every stylesheet and script is linked with a `?v=` number that changes with
each edit, so the server can let browsers keep them for a long time.
on the host, for example:

```
# apache (.htaccess)
<FilesMatch "\.(css|js|woff2?|gif|png|jpg)$">
  Header set Cache-Control "public, max-age=31536000, immutable"
</FilesMatch>
<FilesMatch "\.html$">
  Header set Cache-Control "no-cache"
</FilesMatch>

# nginx
location ~* \.(css|js|woff2?|gif|png|jpg)$ { add_header Cache-Control "public, max-age=31536000, immutable"; }
location ~* \.html$ { add_header Cache-Control "no-cache"; }
```

github pages does not allow custom headers (it caches for ten minutes). `.htaccess`
here is a starting point for apache, not something pages reads.

## serving it safely

the site is public; the repository is not a publishing bundle. if you serve
this folder yourself, point the web server at a clean copy that leaves out
`.git/`, `.gitignore`, `tools/` and `archive/`, deny dotfiles, and switch off
directory listings. the `.htaccess` at the root is a starting point; it also
sets basic security headers and a content-security-policy whose four hashes
cover the small inline frame-guard scripts. regenerate those hashes if you
edit them. github pages ignores the file and cannot set custom headers.

the nextcloud links are **public share tokens**, not credentials. they are in
the page source by design: anyone who reads it can list and download what is
in those folders, including photo metadata. never put a private file in one
of those shares. there are no api keys or passwords in this repository.

## credits

- design based on [Dimension](https://html5up.net/dimension) by HTML5 UP — CC BY 3.0
- type: [Inter](https://rsms.me/inter/) by Rasmus Andersson — SIL OFL 1.1, self-hosted (latin subsets)
- icons: [Font Awesome Free](https://fontawesome.com) (two brand glyphs, subset) — CC BY 4.0 / SIL OFL 1.1
- gallery depth: [Depth Anything V2 Small](https://github.com/DepthAnything/Depth-Anything-V2) — Apache-2.0,
  run with [Transformers.js](https://github.com/huggingface/transformers.js) — Apache-2.0,
  and [ONNX Runtime Web](https://onnxruntime.ai) — MIT
- files served by [Nextcloud](https://nextcloud.com) — AGPL-3.0, self-hosted
- photograph (news): ivopa @ patchlab 2026 — Kachna Baraniewicz

## rights

the template-derived styles follow their licence (CC BY 3.0) and the
third-party pieces above follow theirs.

everything else — music, video, photographs, texts, visual systems and the
code written for this site — is © [indistinct voices over PA], all rights
reserved. ask before reusing.

contact: through the site.

(keep an eye out.)

---

```
[أصوات غير واضحة عبر مكبرات الصوت]
```
