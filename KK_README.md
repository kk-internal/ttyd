# KK Version

This is KodeKloud's fork of [ttyd](https://github.com/tsl0922/ttyd), used as the terminal in labs.
Develop on branches starting with `kk-` (currently `kk-mobile`, based on upstream 1.7.7).
Keep KK changes small and marked with `KK:` comments so upstream updates stay easy to merge.

Loom walkthrough video (recorded for 1.7.3-KK; the build steps below have changed since)

<div>
    <a href="https://www.loom.com/share/af44a3fb1c4f4998bf174b62d51c19a9">
      <p>Explaining the KK TTYD repo/app 📹 - Watch Video</p>
    </a>
    <a href="https://www.loom.com/share/af44a3fb1c4f4998bf174b62d51c19a9">
      <img style="max-width:300px;" src="https://cdn.loom.com/sessions/thumbnails/af44a3fb1c4f4998bf174b62d51c19a9-1690881797687-with-play.gif">
    </a>
</div>

[Loom link](https://www.loom.com/share/af44a3fb1c4f4998bf174b62d51c19a9)

## What is different from upstream

- **`kk_output@` console logging.** Terminal output containing `kk_output@` is logged to the browser console as
  `[ttyd] <output>` (the echoed command line, containing `kk_output@$`, is skipped). Lab checks and the e2e
  tests depend on this; don't remove it.
- **Writable by default, like 1.7.3.** Upstream 1.7.4+ starts read-only unless `-W` is given. Lab images
  start ttyd without flags, so the KK build stays writable by default and keeps `-R`/`--readonly`
  (which wins over `-W`); `-W` is accepted and does nothing extra.
- **Mobile support** (touch devices only, desktop is unchanged):
  - Extra-keys bar under the terminal: Esc, Tab, sticky Ctrl/Alt (tap = next key, double-tap = lock),
    ^C, Paste, arrows, Home/End, PgUp/PgDn, `| ~ / -`, A−/A+.
  - Swipe to scroll with momentum; tap to focus and open the keyboard.
  - Long-press selects a word, drag to extend, then a Copy/Paste menu. Clipboard access falls back to
    `execCommand('copy')` and a paste dialog when the Clipboard API is blocked.
  - Pinch to zoom the font (8–28px); the size is remembered per device in `localStorage`
    (`kk-ttyd:fontSize`) and overrides `fontSize` from the URL or server.
  - On phones (touch screen with a short side under 600px) the server's `fontSize` is capped at 13px,
    because labs start ttyd with `-t fontSize 16`, which leaves only ~39 columns on a phone. A `?fontSize=`
    in the URL or the user's own pinch/A+ choice is not capped; tablets and desktops are unchanged.

### Client options

Besides upstream's options, set with `-t key=value` on the server or `?key=value` in the URL:

| Option | Default | Description |
|---|---|---|
| `disableExtraKeys` | `false` | Hide the extra-keys bar on touch devices |

### Embedding in an iframe

For copy/paste through the Clipboard API, every iframe between the page and the terminal needs
`allow="clipboard-read; clipboard-write"`. Without it, copy/paste still works through the fallbacks.

## Build and run

Build a local image from this checkout and run it on http://localhost:7681:

```bash
# uses the committed frontend (src/html.h)
docker build -t ttyd -f manual.build.dockerfile .
# or: rebuild the frontend from html/ first
docker build -t ttyd -f manual.build.html.dockerfile .

docker run --rm -p 127.0.0.1:7681:7681 -it ttyd
```

These images are for local testing; release binaries come from CI (see below).

## Frontend development

The frontend is a Preact + xterm.js app in `html/`. It needs Node 18+ and Yarn 3 through corepack.

```bash
cd html
corepack enable
yarn install

# dev server on http://localhost:9000, proxying the websocket to a ttyd on localhost:7681
# (e.g. the docker image above)
yarn start

# lint and type-check
npx eslint src --ext .ts,.tsx
npx tsc --noEmit -p .

# production build: inlines everything into ../src/html.h
yarn build
```

`src/html.h` is generated: run `yarn build` and commit it together with the `html/` changes,
otherwise the ttyd binary still serves the old frontend.

## Release

1. Merge the change into the release branch and make sure `src/html.h` is rebuilt.
2. Tag the commit `<upstream version>-KK` (e.g. `1.7.7-KK`; use `1.7.7-KK.1` etc. for follow-ups) and push the tag.
   The version before `-KK` must match `project(ttyd VERSION ...)` in `CMakeLists.txt`.
3. The `release` workflow builds all targets and creates a **draft** GitHub release with `ttyd.x86_64`,
   other architectures and `SHA256SUMS`. Check it and publish it.
4. Lab images download the binary from
   `https://github.com/kk-internal/ttyd/releases/download/<tag>/ttyd.x86_64`
   (`TTYD_VERSION` in the image Dockerfiles). Bump that version to roll out, and set it back to roll back.

The upstream `docker` workflow (publishing `tsl0922/ttyd` images) is disabled in this fork.
