"""App icons: the hourglass, black on white (light) and inverted, white on
black (dark). The outline was traced from the supplied artwork (1200 x 1200,
potrace) and is drawn here in a 1024 x 1024 canvas.

    python3 tools/make-icons.py web/icons gnome-extension/<extension>/icons/<name>-symbolic.svg
    node tools/render-icons.cjs web/icons     # PNG sizes (needs Playwright)
"""
import os
import sys

OUT = sys.argv[1]
SYMBOLIC = sys.argv[2] if len(sys.argv) > 2 else None

# potrace's outline: 1200 x 1200 artwork, y flipped, units of 0.1 px.
HOURGLASS = "M4076 10159 c-200 -26 -415 -149 -546 -312 -59 -74 -143 -238 -164 -322 -31 -125 -38 -238 -27 -434 39 -651 225 -1227 566 -1756 158 -245 291 -400 680 -795 325 -329 344 -354 367 -478 9 -47 9 -77 0 -124 -23 -124 -43 -149 -361 -473 -163 -165 -335 -345 -382 -400 -462 -538 -747 -1173 -843 -1880 -21 -155 -38 -457 -31 -540 35 -388 278 -681 654 -788 76 -22 76 -22 1946 -25 1304 -2 1899 0 1965 8 415 47 726 375 765 805 7 83 -10 385 -31 540 -95 706 -380 1341 -843 1880 -47 55 -217 233 -377 395 -160 162 -302 315 -317 340 -78 135 -70 307 21 431 17 22 158 170 314 328 293 295 422 438 537 595 315 429 527 912 630 1436 50 257 79 634 61 798 -23 206 -106 377 -255 527 -139 139 -305 221 -495 244 -105 14 -3732 13 -3834 0z m2054 -5659 c49 -21 125 -93 694 -659 435 -434 644 -649 657 -676 41 -88 10 -222 -64 -280 -76 -57 -18 -55 -1417 -55 -1399 0 -1341 -2 -1417 55 -74 58 -105 192 -64 280 23 49 1268 1294 1321 1321 98 49 193 54 290 14z"

THEMES = {
    #         tile,      glyph,     in-app edge
    'light': ('#ffffff', '#000000', 'rgba(0,0,0,0.10)'),
    'dark':  ('#000000', '#ffffff', 'rgba(255,255,255,0.12)'),
}


def glyph(fill, scale=1.0):
    """The hourglass, centred, at its size in the artwork (scale 1)."""
    s = 1024 / 1200 * scale
    return (f'<g transform="translate(512 512) scale({s:.5f}) translate(-600 -600)">'
            f'<g transform="translate(0 1200) scale(0.1 -0.1)"><path fill="{fill}" d="{HOURGLASS}"/></g></g>')


def tile(t):
    """Rounded tile on a transparent square: in-app logo, browser tab, manifest."""
    bg, fg, edge = THEMES[t]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" rx="230" fill="{bg}"/>
  <rect x="2" y="2" width="1020" height="1020" rx="228" fill="none" stroke="{edge}" stroke-width="4"/>
  {glyph(fg)}
</svg>
'''


def square(t, scale=1.0):
    """Full-bleed square: the system rounds the corners (iPhone, Android)."""
    bg, fg, _ = THEMES[t]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" fill="{bg}"/>
  {glyph(fg, scale)}
</svg>
'''


def adaptive():
    """Browser-tab icon that follows the system appearance."""
    lb, lf, le = THEMES['light']
    db, df, de = THEMES['dark']
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <style>.bg{{fill:{lb}}}.edge{{stroke:{le}}}.glyph path{{fill:{lf}}}@media (prefers-color-scheme: dark){{.bg{{fill:{db}}}.edge{{stroke:{de}}}.glyph path{{fill:{df}}}}}</style>
  <rect class="bg" width="1024" height="1024" rx="230"/>
  <rect class="edge" x="2" y="2" width="1020" height="1020" rx="228" fill="none" stroke-width="4"/>
  <g class="glyph">{glyph('currentColor')}</g>
</svg>
'''.replace('fill="currentColor" ', '')


def write(name, text):
    with open(os.path.join(OUT, name), 'w') as f:
        f.write(text)


write('icon.svg', adaptive())
write('icon-light.svg', tile('light'))
write('icon-dark.svg', tile('dark'))
write('apple-touch.svg', square('light'))         # iPhone home screen, light mode
write('apple-touch-dark.svg', square('dark'))     # iPhone home screen, dark mode
write('maskable.svg', square('light', 0.82))      # Android crops to any shape
write('badge.svg', f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">{glyph("#ffffff", 1.3)}</svg>\n')
if SYMBOLIC:
    with open(SYMBOLIC, 'w') as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 1024 1024">{glyph("#2e3436", 1.3)}</svg>\n')
