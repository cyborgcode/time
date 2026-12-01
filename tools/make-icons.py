"""Kairos icons: the grayscale stopwatch in a light tile and its dark twin.

Both themes share one geometry, so the dark icon is the same picture with
the Adwaita grays reversed. Writes every SVG variant into the given folder:

    python3 tools/make-icons.py web/icons
    node tools/render-icons.cjs web/icons     # PNG sizes (needs Playwright)
"""
import os
import sys

OUT = sys.argv[1]

THEMES = {
    #        face top,  face bottom, edge,      track,     ink
    'light': ('#e6e6ea', '#d3d3d8', '#a8a7ad', '#bdbcc2', '#3d3846'),
    'dark':  ('#232327', '#111113', '#050506', '#3a3a40', '#cfcfd4'),
}

# The stopwatch, drawn for a 512 tile whose face spans x 40-472, y 36-458.
GLYPH = '''<rect x="223" y="70" width="66" height="34" rx="13" fill="{ink}"/>
    <rect x="244" y="98" width="24" height="26" fill="{ink}"/>
    <circle cx="256" cy="276" r="132" fill="none" stroke="{track}" stroke-width="34"/>
    <path d="M256 144 A132 132 0 1 1 141.7 210" fill="none" stroke="{ink}" stroke-width="34" stroke-linecap="round"/>
    <path d="M256 276 L256 196" stroke="{ink}" stroke-width="22" stroke-linecap="round"/>
    <circle cx="256" cy="276" r="22" fill="{ink}"/>'''
CENTER_Y = 247.5  # middle of the stopwatch and of the face
GLYPH_SCALE = 0.92  # the stopwatch's size inside the tile


def placed(glyph, scale=GLYPH_SCALE, center_y=CENTER_Y):
    """The stopwatch scaled about its own centre, which lands on (256, 256 or CENTER_Y)."""
    return f'<g transform="translate(256 {center_y}) scale({scale:.4f}) translate(-256 -{CENTER_Y})">\n    {glyph}\n  </g>'


def tile(theme):
    """Rounded tile on a transparent square: favicon, in-app logo, manifest."""
    top, bottom, edge, track, ink = THEMES[theme]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="face" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{top}"/><stop offset="1" stop-color="{bottom}"/></linearGradient>
  </defs>
  <rect x="40" y="54" width="432" height="422" rx="96" fill="{edge}"/>
  <rect x="40" y="36" width="432" height="422" rx="96" fill="url(#face)"/>
  {placed(GLYPH.format(ink=ink, track=track))}
</svg>
'''


def adaptive():
    """Favicon that follows the system appearance."""
    light, dark = THEMES['light'], THEMES['dark']
    glyph = GLYPH.replace('fill="{ink}"', 'class="ink"').replace('stroke="{ink}"', 'class="inks"').replace('stroke="{track}"', 'class="track"')
    css = lambda t: f'.top{{stop-color:{t[0]}}}.bottom{{stop-color:{t[1]}}}.edge{{fill:{t[2]}}}.track{{stroke:{t[3]}}}.ink{{fill:{t[4]}}}.inks{{stroke:{t[4]}}}'
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <style>{css(light)}@media (prefers-color-scheme: dark){{{css(dark)}}}</style>
  <defs>
    <linearGradient id="face" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="top"/><stop offset="1" class="bottom"/></linearGradient>
  </defs>
  <rect class="edge" x="40" y="54" width="432" height="422" rx="96"/>
  <rect x="40" y="36" width="432" height="422" rx="96" fill="url(#face)"/>
  {placed(glyph)}
</svg>
'''


def square(theme, scale):
    """Full-bleed square (the system rounds the corners). scale 512/432 keeps
    the stopwatch exactly as big, relative to the icon, as in the tile."""
    top, bottom, edge, track, ink = THEMES[theme]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="face" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{top}"/><stop offset="1" stop-color="{bottom}"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#face)"/>
  {placed(GLYPH.format(ink=ink, track=track), scale * GLYPH_SCALE, 256)}
</svg>
'''


def write(name, text):
    with open(os.path.join(OUT, name), 'w') as f:
        f.write(text)


write('icon.svg', adaptive())
write('icon-light.svg', tile('light'))
write('icon-dark.svg', tile('dark'))
write('apple-touch.svg', square('light', 512 / 432))       # iPhone home screen
write('apple-touch-dark.svg', square('dark', 512 / 432))
write('maskable.svg', square('light', 1.0))                # Android crops to any shape
