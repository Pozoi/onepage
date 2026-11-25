# One Page

An EPUB reader for big screens that looks and reads like a printed book:
two-page spreads (or one page, your choice), book typography, running heads
and page numbers.

## Download

Installers for Linux (deb, rpm, AppImage), Windows and macOS are attached to
each [release](../../releases).

## Keys

| Key                      | Action            |
|--------------------------|-------------------|
| → ↓ PageDown Space       | next page         |
| ← ↑ PageUp Shift+Space   | previous page     |
| Home / End               | start / end       |
| T                        | contents          |
| L                        | library           |
| I                        | pictures on the visible page(s), full screen; ← → between them, Esc or I to close |
| /                        | find a book (in the library) |
| + / −                    | type size         |
| F11                      | full screen on/off |
| Esc                      | close panel, then leave full screen |

Clicking the left or right half of the book also turns the page. While
reading only the book and a thin progress line are shown (in full screen also a
small clock, when there is room beside the book); move the mouse to the top edge for the
toolbar (library, contents, one/two pages, typography, full screen).

## Build from source

You need [Node.js](https://nodejs.org) 18 or newer, [Rust](https://rustup.rs)
and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/)
for your OS (on Debian/Ubuntu: `libwebkit2gtk-4.1-dev librsvg2-dev patchelf`).

    npm install          # also copies JSZip and the fonts into src/vendor
    npm run dev          # start the app
    npm run build        # build installable packages (deb, rpm, AppImage)

## Library and settings

Every book you open is added to the library with its file path, your place,
progress and its own typography (typeface, size, line spacing). On start the
app offers to continue the last book. If a book file was moved, opening it from
the library asks where it is now; your page is kept.

The library lists the 12 most recently read books, with a "Show all" link
for the rest. Once there are more than 12, a find box (press `/`) narrows the
list by title or author; Enter opens the first match, Esc clears it.

Data is stored as JSON in the standard config folder:

- Linux: `~/.config/app.onepage.reader/`
- macOS: `~/Library/Application Support/app.onepage.reader/`
- Windows: `%APPDATA%\app.onepage.reader\`

`settings.json` holds global choices (one/two pages, last book),
`library.json` holds the books.

## Layout

- `src/reader.js` – EPUB parsing (JSZip), library, pagination and navigation
- `src/flow.css`  – typography of the book text (inside a shadow root)
- `src/style.css` – the desk, the book, toolbar and contents drawer
- `src-tauri/`    – the Tauri v2 desktop shell (config files, reading books from disk)

## Releasing

Versions are the release date as year.month.day, without leading zeros
(26.11.25, 27.1.5), at most one release a day. Set it in `package.json`,
`src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, then push a tag:

    git tag v26.11.25 && git push origin v26.11.25

GitHub Actions builds the installers and attaches them to a draft release,
which you publish from the Releases page.

## License

One Page is released under the [MIT License](LICENSE).

It ships with third-party components under their own licenses:
[JSZip](https://github.com/Stuk/jszip) (MIT or GPLv3), and the typefaces
EB Garamond, Literata, Crimson Pro, Libre Baskerville and Inter via
[Fontsource](https://fontsource.org) (SIL Open Font License 1.1).
