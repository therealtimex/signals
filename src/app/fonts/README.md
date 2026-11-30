# Self-hosted fonts

`src/app/layout.tsx` loads these with `next/font/local`, so `next build` never fetches fonts. It used
to fetch them from Google Fonts at build time, and a failed fetch broke release-target builds in CI.

| File | Family, CSS variable | Version | Axes | Code points | Bytes | sha256 |
|---|---|---|---|---|---|---|
| `PlusJakartaSans-Variable.woff2` | Plus Jakarta Sans, `--font-display` (weights 400–800 used) | 2.071 | wght 200–800 | 614 | 39 296 | `af7c26fc62fce5f60dd8056a33117aa3314e79f4412110eb11b86fadc691e560` |
| `Inter-Variable.woff2` | Inter, `--font-body` | 4.001 (git-66647c0bb) | wght 100–900; opsz pinned at 14 | 1 680 | 157 204 | `cd91a909b0cb5cf46590dd105e8cbf0d442c6cdbf261ea79635aac4e9b4f3318` |
| `JetBrainsMono-Variable.woff2` | JetBrains Mono, `--font-mono` | 2.211 | wght 100–800 | 667 | 57 672 | `40a32f318015ccafeba60e7654f245adf6ee3203e455296904f2de8df83163cf` |

**Source:** [google/fonts](https://github.com/google/fonts) at commit
`5026800714d07231937d92eb4cceabf06e05d74e`, which is what Google Fonts serves from:

- `ofl/plusjakartasans/PlusJakartaSans[wght].ttf` (upstream: <https://github.com/tokotype/PlusJakartaSans>)
- `ofl/inter/Inter[opsz,wght].ttf` (upstream: <https://github.com/rsms/inter>)
- `ofl/jetbrainsmono/JetBrainsMono[wght].ttf` (upstream: <https://github.com/JetBrains/JetBrainsMono>)

`scripts/build-local-fonts.py` downloads them, checks each file's git blob SHA, and builds these files
the way Google Fonts served them to Next.js's Google Fonts loader:
- the same axes;
- no hinting;
- the same OpenType features;
- every subset Google served for the family: latin, latin-ext and **vietnamese**, plus cyrillic and
  greek where the family has them.

Rerunning it reproduces these files byte for byte. Nothing in the build or the gates runs it.

**Checked against what Google served** (Next.js's Google Fonts loader output for this app, 17 subset files):
- **Glyphs:** every glyph matches outline for outline and advance for advance, at the minimum, 400,
  700 and maximum weights (12 308 code point × weight pairs).
- **Metrics:** the same vertical metrics.
- **Extra code points:** the local files cover a few that Google's ranges declared but its subset
  files left out (spaces, dashes, ‡, ‰). Those used to fall back to another font.
- **Kerning:** Vietnamese text can now kern across letters that Google split into separate subset
  files, such as "V" + "ă". Strings with such pairs end up to 0.75 px narrower at 14 px, which is the
  font's intended spacing.

**License:** SIL Open Font License 1.1, with no Reserved Font Name. The license text sits beside each
font (`*-OFL.txt`). Each `.woff2` also carries its copyright and license in its `name` table (IDs 0,
13 and 14), because a build ships the font without the `.txt` file.
