"""Kairos icons: a stopwatch with an orange hand, on a black tile (the main
icon) and on a light-gray tile (its twin for light mode).

Every variant is drawn from one geometry in a 1024 x 1024 canvas:

    python3 tools/make-icons.py web/icons gnome-extension/kairos@cyborgcode.github.io/icons/kairos-symbolic.svg
    node tools/render-icons.cjs web/icons     # PNG sizes (needs Playwright)
"""
import math
import os
import sys

OUT = sys.argv[1]
SYMBOLIC = sys.argv[2] if len(sys.argv) > 2 else None

# Geometry (1024 canvas). The ring sits a little below the middle so the
# stopwatch, crown included, looks centred.
CX, CY = 512, 551
R_OUT, R_IN = 327, 274            # ring edges
R = (R_OUT + R_IN) / 2            # ring centre line
RING_W = R_OUT - R_IN
HAND_W, HAND_TOP = 33, 309        # hand width and the y of its tip
PIVOT_R, HOLE_R = 39.5, 15
BUTTON_ANGLE = 45                 # side button, degrees clockwise from 12 o'clock
BUTTON_DIST, BUTTON_SIDE = 407, 95

THEMES = {
    #         tile top,  tile bottom, metal top, metal bottom, stem,     hand top,  hand bottom, edge
    'dark':  ('#0c0c0c', '#040404', '#f8f8f8', '#c3c3c5', '#b9b9bb', '#f99a0e', '#ea7404', 'rgba(255,255,255,0.07)'),
    'light': ('#e6e6ea', '#d3d3d8', '#4a4653', '#2c2932', '#3a3641', '#f99a0e', '#ea7404', 'rgba(0,0,0,0.06)'),
}

# A dim light from above (as in the original artwork): a soft glow over the
# top of the tile, a lit spot on the upper half of the dial face, and a faint
# glint along the tile's top edge. Values are white opacities.
LIGHT = {
    #          glow over the tile, spot on the dial, top-edge glint
    'dark':  (0.012, 0.036, 0.10),
    'light': (0.30, 0.22, 0.55),
}


def defs(t):
    tile_top, tile_bottom, metal_top, metal_bottom, _, hand_top, hand_bottom, _ = THEMES[t]
    glow, spot, glint = LIGHT[t]
    return f'''<defs>
    <linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{tile_top}"/><stop offset="1" stop-color="{tile_bottom}"/></linearGradient>
    <linearGradient id="metal" gradientUnits="userSpaceOnUse" x1="0" y1="{CY - R_OUT}" x2="0" y2="{CY + R_OUT}"><stop offset="0" stop-color="{metal_top}"/><stop offset="1" stop-color="{metal_bottom}"/></linearGradient>
    <linearGradient id="cap" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{metal_top}"/><stop offset="1" stop-color="{metal_bottom}"/></linearGradient>
    <linearGradient id="hand" gradientUnits="userSpaceOnUse" x1="0" y1="{HAND_TOP}" x2="0" y2="{CY + PIVOT_R}"><stop offset="0" stop-color="{hand_top}"/><stop offset="1" stop-color="{hand_bottom}"/></linearGradient>
    <radialGradient id="glow" cx="0.5" cy="-0.1" r="0.95"><stop offset="0" stop-color="#fff" stop-opacity="{glow}"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <radialGradient id="spot" gradientUnits="userSpaceOnUse" cx="{CX}" cy="{CY - R_IN * 0.3:.0f}" r="{R_IN * 1.45:.0f}"><stop offset="0" stop-color="#fff" stop-opacity="{spot}"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <linearGradient id="glint" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="{glint}"/><stop offset=".12" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>'''


def stopwatch(t):
    """The stopwatch in colour: crown, side button, ring, hand, pivot."""
    _, _, _, _, stem, _, _, _ = THEMES[t]
    a = math.radians(BUTTON_ANGLE)
    bx, by = CX + BUTTON_DIST * math.sin(a), CY - BUTTON_DIST * math.cos(a)
    return f'''<circle cx="{CX}" cy="{CY}" r="{R_IN}" fill="url(#spot)"/>
    <rect x="{CX - 30}" y="{CY - R_OUT - 52}" width="60" height="64" fill="{stem}"/>
    <rect x="{CX - 110}" y="{CY - R_OUT - 103}" width="220" height="74" rx="27" fill="url(#cap)"/>
    <g transform="rotate({BUTTON_ANGLE} {CX} {CY})">
      <rect x="{CX - 17}" y="{CY - BUTTON_DIST + 30}" width="34" height="{BUTTON_DIST - R_OUT - 20}" fill="{stem}"/>
    </g>
    <rect x="{bx - BUTTON_SIDE / 2:.1f}" y="{by - BUTTON_SIDE / 2:.1f}" width="{BUTTON_SIDE}" height="{BUTTON_SIDE}" rx="17" fill="url(#cap)" transform="rotate({BUTTON_ANGLE} {bx:.1f} {by:.1f})"/>
    <circle cx="{CX}" cy="{CY}" r="{R}" fill="none" stroke="url(#metal)" stroke-width="{RING_W}"/>
    <path d="M{CX} {HAND_TOP + HAND_W / 2} V{CY - PIVOT_R + 4}" stroke="url(#hand)" stroke-width="{HAND_W}" stroke-linecap="round"/>
    <circle cx="{CX}" cy="{CY}" r="{(PIVOT_R + HOLE_R) / 2}" fill="none" stroke="url(#hand)" stroke-width="{PIVOT_R - HOLE_R}"/>'''


def mono(ink, ring_w=RING_W + 8):
    """One-colour silhouette (notification badge, GNOME symbolic icon)."""
    a = math.radians(BUTTON_ANGLE)
    bx, by = CX + BUTTON_DIST * math.sin(a), CY - BUTTON_DIST * math.cos(a)
    return f'''<rect x="{CX - 34}" y="{CY - R_OUT - 52}" width="68" height="64" fill="{ink}"/>
  <rect x="{CX - 116}" y="{CY - R_OUT - 107}" width="232" height="80" rx="28" fill="{ink}"/>
  <g transform="rotate({BUTTON_ANGLE} {CX} {CY})"><rect x="{CX - 22}" y="{CY - BUTTON_DIST + 30}" width="44" height="{BUTTON_DIST - R_OUT - 20}" fill="{ink}"/></g>
  <rect x="{bx - 52:.1f}" y="{by - 52:.1f}" width="104" height="104" rx="18" fill="{ink}" transform="rotate({BUTTON_ANGLE} {bx:.1f} {by:.1f})"/>
  <circle cx="{CX}" cy="{CY}" r="{R}" fill="none" stroke="{ink}" stroke-width="{ring_w}"/>
  <path d="M{CX} {HAND_TOP + 30} V{CY}" stroke="{ink}" stroke-width="{HAND_W + 22}" stroke-linecap="round"/>
  <circle cx="{CX}" cy="{CY}" r="{PIVOT_R + 10}" fill="{ink}"/>'''


def placed(body, scale):
    return f'<g transform="translate(512 512) scale({scale:.4f}) translate(-512 -512)">\n    {body}\n  </g>'


def tile(t):
    """Rounded tile on a transparent square: in-app logo, browser tab, manifest."""
    edge = THEMES[t][7]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  {defs(t)}
  <rect width="1024" height="1024" rx="230" fill="url(#tile)"/>
  <rect width="1024" height="1024" rx="230" fill="url(#glow)"/>
  <rect x="2" y="2" width="1020" height="1020" rx="228" fill="none" stroke="{edge}" stroke-width="4"/>
  <rect x="3" y="3" width="1018" height="1018" rx="227" fill="none" stroke="url(#glint)" stroke-width="6"/>
  {stopwatch(t)}
</svg>
'''


def square(t, scale=1.0):
    """Full-bleed square: the system rounds the corners (iPhone, Android)."""
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  {defs(t)}
  <rect width="1024" height="1024" fill="url(#tile)"/>
  <rect width="1024" height="1024" fill="url(#glow)"/>
  <rect width="1024" height="64" fill="url(#glint)"/>
  {placed(stopwatch(t), scale)}
</svg>
'''


def adaptive():
    """Browser-tab icon that follows the system appearance."""
    light, dark = tile('light'), tile('dark')
    body = lambda svg: svg.split('\n', 1)[1].rsplit('</svg>', 1)[0]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <style>.dark{{display:none}}@media (prefers-color-scheme: dark){{.light{{display:none}}.dark{{display:inline}}}}</style>
  <svg class="light" viewBox="0 0 1024 1024">{body(light).replace('id="', 'id="l-').replace('url(#', 'url(#l-')}</svg>
  <svg class="dark" viewBox="0 0 1024 1024">{body(dark).replace('id="', 'id="d-').replace('url(#', 'url(#d-')}</svg>
</svg>
'''


def write(name, text):
    with open(os.path.join(OUT, name), 'w') as f:
        f.write(text)


write('icon.svg', adaptive())
write('icon-light.svg', tile('light'))
write('icon-dark.svg', tile('dark'))
write('apple-touch.svg', square('light'))          # iPhone home screen, light mode
write('apple-touch-dark.svg', square('dark'))      # iPhone home screen, dark mode
write('maskable.svg', square('dark', 0.8))          # Android crops to any shape
write('badge.svg', f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">\n  {mono("#ffffff")}\n</svg>\n')
if SYMBOLIC:
    with open(SYMBOLIC, 'w') as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 1024 1024">\n  {mono("#2e3436", RING_W + 30)}\n</svg>\n')
