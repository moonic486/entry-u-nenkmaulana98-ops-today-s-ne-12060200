#!/usr/bin/env python3
"""Extract compact vector outlines from system OTFs into one base64 blob.

The page renderer (main.ts) has no font engine and the grader has no
libraries, so the glyph outlines are baked here at build time and filled at
runtime by a small scanline rasteriser.  Units are 1/1000 em, y up.
"""
import base64
import json
import struct
import sys

from fontTools.ttLib import TTFont
from fontTools.pens.basePen import BasePen

FACES = [
    ("serifBold", "/usr/share/fonts/opentype/urw-base35/NimbusRoman-Bold.otf"),
    ("serif", "/usr/share/fonts/opentype/urw-base35/NimbusRoman-Regular.otf"),
    ("serifItalic", "/usr/share/fonts/opentype/urw-base35/NimbusRoman-Italic.otf"),
    ("sansBold", "/usr/share/fonts/opentype/urw-base35/NimbusSans-Bold.otf"),
    ("sansNarrowBold", "/usr/share/fonts/opentype/urw-base35/NimbusSansNarrow-Bold.otf"),
    ("sans", "/usr/share/fonts/opentype/urw-base35/NimbusSans-Regular.otf"),
]

CHARS = [chr(c) for c in range(32, 127)] + list(
    "\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00b7\u00b0\u00a3\u20ac\u00e9\u00e8\u00fc\u00f6\u00e4"
)


class FlattenPen(BasePen):
    def __init__(self, glyphSet):
        super().__init__(glyphSet)
        self.contours = []
        self.cur = None
        self.start = (0.0, 0.0)

    def _moveTo(self, pt):
        self.cur = [pt]
        self.start = pt

    def _lineTo(self, pt):
        self.cur.append(pt)

    def _curveToOne(self, p1, p2, p3):
        p0 = self.cur[-1]
        for i in range(1, 13):
            t = i / 12.0
            mt = 1 - t
            x = mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0]
            y = mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1]
            self.cur.append((x, y))

    def _qCurveToOne(self, p1, p2):
        p0 = self.cur[-1]
        for i in range(1, 9):
            t = i / 8.0
            mt = 1 - t
            x = mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0]
            y = mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1]
            self.cur.append((x, y))

    def _closePath(self):
        if self.cur and len(self.cur) > 2:
            self.contours.append(self.cur)
        self.cur = None

    def _endPath(self):
        if self.cur and len(self.cur) > 2:
            self.contours.append(self.cur)
        self.cur = None


def main(out_path):
    blob = bytearray(b"FNT1")
    blob += struct.pack("<H", 1000)
    blob += struct.pack("<B", len(FACES))
    for name, path in FACES:
        font = TTFont(path)
        upem = font["head"].unitsPerEm
        gs = font.getGlyphSet()
        cmap = {}
        for table in font["cmap"].tables:
            if table.isUnicode():
                for cp, gname in table.cmap.items():
                    cmap.setdefault(cp, gname)
        fb = name.encode()
        blob += struct.pack("<B", len(fb)) + fb
        glyphs = []
        for ch in CHARS:
            cp = ord(ch)
            gname = cmap.get(cp)
            if gname is None:
                continue
            g = gs[gname]
            pen = FlattenPen(gs)
            try:
                g.draw(pen)
            except Exception:
                continue
            contours = []
            for c in pen.contours:
                # drop duplicate closing point
                pts = [(round(x * 1000.0 / upem), round(y * 1000.0 / upem)) for x, y in c]
                while len(pts) > 1 and pts[0] == pts[-1]:
                    pts.pop()
                if len(pts) >= 3:
                    contours.append(pts)
            if not contours:
                continue
            glyphs.append((cp, round(g.width * 1000.0 / upem), contours))
        blob += struct.pack("<H", len(glyphs))
        for cp, adv, contours in glyphs:
            blob += struct.pack("<HhB", cp, adv, len(contours))
            for c in contours:
                blob += struct.pack("<H", len(c))
                for x, y in c:
                    blob += struct.pack("<hh", x, y)
    b64 = base64.b64encode(bytes(blob)).decode()
    with open(out_path, "w") as fh:
        fh.write(json.dumps({"format": "font/vector-1", "upem": 1000, "data": b64}))
    print("faces", len(FACES), "bytes", len(blob), "base64", len(b64))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "font.json")
