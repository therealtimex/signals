#!/usr/bin/env python3
"""Rebuild the self-hosted fonts in src/app/fonts/ (WP-F1).

`next build` used to fetch these three families from Google Fonts (Next.js's Google Fonts loader), and that
fetch failed release-target builds in CI. The app now loads them with `next/font/local`. This script
records exactly how the committed files were made, so they can be checked or rebuilt. Nothing in the
build or the gates runs it.

  python3 -m venv /tmp/fontenv && /tmp/fontenv/bin/pip install fonttools==4.55.3 brotli==1.1.0
  /tmp/fontenv/bin/python scripts/build-local-fonts.py

Each font comes from the google/fonts repository at a pinned commit, the source Google Fonts serves
from, and is checked against its git blob SHA. It is then made the way Google serves it to
Next.js's Google Fonts loader:
- the same variable axes: the full `wght` axis; Inter's `opsz` axis pinned at its default, 14,
  because the app never asked Google for `opsz`;
- no hinting (Google's served files drop `prep`) and no `DSIG`;
- every subset Google serves for the family, not only `latin`: `subsets` in Next.js's Google Fonts loader only
  chose what to preload, and the other subsets (Vietnamese among them) still loaded on demand. The
  ranges below are the union of the `unicode-range`s in the `@font-face` rules Next.js's Google Fonts loader
  emitted for this app (latin, latin-ext, vietnamese, cyrillic(-ext), greek(-ext) where the family
  has them).
"""
import hashlib
import io
import os
import sys
import urllib.request

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

GOOGLE_FONTS_COMMIT = "5026800714d07231937d92eb4cceabf06e05d74e"
RAW = f"https://raw.githubusercontent.com/google/fonts/{GOOGLE_FONTS_COMMIT}"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "app", "fonts")

FAMILIES = {
    "Inter": {
        "font": ("ofl/inter/Inter%5Bopsz,wght%5D.ttf", "047c92f6e2212473dc436020afed689527076d44"),
        "license": ("ofl/inter/OFL.txt", "21f6aff961064c2e429f570995e446bcdd555422"),
        "pin": {"opsz": 14},
        "unicodes": "U+0000-02CC,U+02CE-02D7,U+02DA,U+02DC-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-052F,U+1C80-1C8A,U+1D00-1DBF,U+1E00-206F,U+20A0-20C4,U+2113,U+2116,U+2122,U+2191,U+2193,U+2212,U+2215,U+2C60-2C7F,U+2DE0-2DFF,U+A640-A69F,U+A720-A7FF,U+FE2E-FE2F,U+FEFF,U+FFFD",
    },
    "PlusJakartaSans": {
        "font": ("ofl/plusjakartasans/PlusJakartaSans%5Bwght%5D.ttf", "0cb13a998ed525ba226d911b10d6c4c4f923a961"),
        "license": ("ofl/plusjakartasans/OFL.txt", "ea69b0ca12a02556c436680ea0a159efb7a748fa"),
        "pin": {},
        "unicodes": "U+0000-02CC,U+02CE-02D7,U+02DA,U+02DC-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+0460-052F,U+1C80-1C8A,U+1D00-1DBF,U+1E00-1EFF,U+2000-206F,U+20A0-20C4,U+2113,U+2122,U+2191,U+2193,U+2212,U+2215,U+2C60-2C7F,U+2DE0-2DFF,U+A640-A69F,U+A720-A7FF,U+FE2E-FE2F,U+FEFF,U+FFFD",
    },
    "JetBrainsMono": {
        "font": ("ofl/jetbrainsmono/JetBrainsMono%5Bwght%5D.ttf", "aa310be8b717fe3774f9444dd89d5f4101cc6d10"),
        "license": ("ofl/jetbrainsmono/OFL.txt", "821a3dac22aff15a1f1c9689a1d79c45bb58ca39"),
        "pin": {},
        "unicodes": "U+0000-02CC,U+02CE-02D7,U+02DA,U+02DC-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-052F,U+1C80-1C8A,U+1D00-1DBF,U+1E00-1EFF,U+2000-206F,U+20A0-20C4,U+2113,U+2116,U+2122,U+2191,U+2193,U+2212,U+2215,U+2C60-2C7F,U+2DE0-2DFF,U+A640-A69F,U+A720-A7FF,U+FE2E-FE2F,U+FEFF,U+FFFD",
    },
}


def fetch(path, blob_sha):
    data = urllib.request.urlopen(f"{RAW}/{path}", timeout=60).read()
    actual = hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()
    if actual != blob_sha:
        sys.exit(f"{path}: git blob {actual}, expected {blob_sha}")
    return data


def build(name, spec):
    font = TTFont(io.BytesIO(fetch(*spec["font"])))
    if spec["pin"]:
        font = instancer.instantiateVariableFont(font, spec["pin"])
        # Reload from bytes: the subsetter cannot read the instancer's in-memory gvar table.
        buffer = io.BytesIO()
        font.recalcTimestamp = False
        font.save(buffer)
        font = TTFont(io.BytesIO(buffer.getvalue()))
    options = subset.Options()
    # The features Google keeps: fontTools' defaults (kern, liga, calt, ccmp, mark, locl, frac, ...)
    # plus pnum and tnum. Optional sets such as Inter's cv01-cv14 and ss01-ss08 are dropped.
    options.layout_features += ["pnum", "tnum"]
    options.name_IDs = ["*"]
    options.name_languages = ["*"]
    options.notdef_outline = True
    options.hinting = False
    options.drop_tables += ["DSIG"]
    options.flavor = "woff2"
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=subset.parse_unicodes(spec["unicodes"]))
    subsetter.subset(font)
    target = os.path.join(OUT, f"{name}-Variable.woff2")
    font.flavor = "woff2"
    # Keep the source's head.modified, so a rebuild is byte-identical to the committed file.
    font.recalcTimestamp = False
    font.save(target)
    with open(os.path.join(OUT, f"{name}-OFL.txt"), "wb") as handle:
        handle.write(fetch(*spec["license"]))
    print(f"{os.path.relpath(target)}: {os.path.getsize(target)} bytes")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for family, spec in FAMILIES.items():
        build(family, spec)
