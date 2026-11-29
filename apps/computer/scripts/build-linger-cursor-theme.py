#!/usr/bin/env python3
"""Deterministic generator for the Linger sculpted purple cua-driver cursor theme.

Builds a bounded dotLottie source archive conforming to `cua.cursor-theme/2`
(128x128 @ 30 fps, `cua-driver-actions-v2`) and optionally invokes `cua-driver`
to validate and compile `com.heylinger.cursor.purple.cua-theme`.

Geometry and palette match the Chrome extension tab overlay sculpted cursor:
  - Light primary purple: #8A56D6, highlight #A57AF2, deep #7A45D0
  - Dark-mode bright accent: #B98EFF
  - Pure white halo: #FFFFFF
  - Subtle dark-violet outer shadow rim: rgba(25, 10, 50, 0.34)
  - Pointer body (viewBox 0 0 22 22):
      M0 0 L17.4 7.3 C18.9 7.9 18.9 9.0 17.5 9.4
      Q9.8 11.2 7.6 18.6 C7.1 20.1 5.8 20.2 5.4 18.7 Z
  - Main ridge bevel highlight: M2.4 2.9 L12.8 7.3
  - Floating orb: cx=14.2, cy=15.2, r=2
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import zipfile

THEME_ID = "com.heylinger.cursor.purple"
THEME_NAME = "Linger Purple"
THEME_VERSION = "1.0.0"
CANVAS_SIZE = 128
FPS = 30

# Place the hotspot at (28, 28) on the 128x128 canvas so expanding click ripples
# and outer glow halos around the tip never clip against the canvas edge, while
# keeping the pointer prominent (~64px tall at 3.15x scale).
HOTSPOT_X = 28
HOTSPOT_Y = 28
CURSOR_SCALE = 3.15

# Exact Linger purple palette (normalized 0..1 RGBA for Lottie).
COLOR_PRIMARY = [138 / 255, 86 / 255, 214 / 255, 1.0]        # #8A56D6
COLOR_HIGHLIGHT = [165 / 255, 122 / 255, 242 / 255, 1.0]     # #A57AF2
COLOR_DEEP = [122 / 255, 69 / 255, 208 / 255, 1.0]           # #7A45D0
COLOR_DARK_BRIGHT = [185 / 255, 142 / 255, 255 / 255, 1.0]   # #B98EFF
COLOR_WHITE = [1.0, 1.0, 1.0, 1.0]                           # #FFFFFF
COLOR_RIM = [25 / 255, 10 / 255, 50 / 255, 1.0]              # rgb(25, 10, 50)

# Fixed ZIP entry timestamp for bit-for-bit reproducible archives.
ZIP_TIMESTAMP = (2026, 1, 1, 0, 0, 0)

ACTIONS = (
    "idle",
    "observe",
    "click",
    "drag",
    "scroll",
    "text",
    "key",
    "navigate",
    "app",
    "transfer",
    "record",
    "system",
)


def _r(value: float) -> float:
    return round(value, 4)


def _pt(x: float, y: float, ox: float = 0.0, oy: float = 0.0) -> list[float]:
    return [_r(HOTSPOT_X + x * CURSOR_SCALE + ox), _r(HOTSPOT_Y + y * CURSOR_SCALE + oy)]


def _vec(dx: float, dy: float) -> list[float]:
    return [_r(dx * CURSOR_SCALE), _r(dy * CURSOR_SCALE)]


def pointer_body_path(ox: float = 0.0, oy: float = 0.0) -> dict:
    """Exact cubic Bezier conversion of the sculpted Linger cursor path."""
    # M0 0 L17.4 7.3 C18.9 7.9 18.9 9.0 17.5 9.4 Q9.8 11.2 7.6 18.6 C7.1 20.1 5.8 20.2 5.4 18.7 Z
    # Quadratic Q(9.8, 11.2) from P2(17.5, 9.4) to P3(7.6, 18.6) elevates exactly to:
    #   P2.out = (2/3) * (Q - P2) = (-5.1333, 1.2)
    #   P3.in  = (2/3) * (Q - P3) = (1.4667, -4.9333)
    return {
        "c": True,
        "v": [
            _pt(0.0, 0.0, ox, oy),
            _pt(17.4, 7.3, ox, oy),
            _pt(17.5, 9.4, ox, oy),
            _pt(7.6, 18.6, ox, oy),
            _pt(5.4, 18.7, ox, oy),
        ],
        "i": [
            _vec(0.0, 0.0),
            _vec(0.0, 0.0),
            _vec(1.4, -0.4),
            _vec(2.0 / 3.0 * (9.8 - 7.6), 2.0 / 3.0 * (11.2 - 18.6)),
            _vec(0.4, 1.5),
        ],
        "o": [
            _vec(0.0, 0.0),
            _vec(1.5, 0.6),
            _vec(2.0 / 3.0 * (9.8 - 17.5), 2.0 / 3.0 * (11.2 - 9.4)),
            _vec(-0.5, 1.5),
            _vec(0.0, 0.0),
        ],
    }


def upper_facet_path() -> dict:
    """Subtle top-facet highlight polygon echoing the #A57AF2 -> #7A45D0 gradient."""
    return {
        "c": True,
        "v": [
            _pt(0.8, 0.5),
            _pt(16.6, 7.2),
            _pt(15.6, 8.6),
            _pt(9.2, 9.6),
            _pt(3.5, 6.4),
        ],
        "i": [
            _vec(0.0, 0.0),
            _vec(0.0, 0.0),
            _vec(0.4, -0.4),
            _vec(1.8, -0.4),
            _vec(0.0, 0.0),
        ],
        "o": [
            _vec(0.0, 0.0),
            _vec(0.4, 0.2),
            _vec(-1.8, 0.4),
            _vec(-1.6, -0.8),
            _vec(0.0, 0.0),
        ],
    }


def bevel_ridge_path() -> dict:
    """Exact main ridge bevel line M2.4 2.9 L12.8 7.3."""
    return {
        "c": False,
        "v": [_pt(2.4, 2.9), _pt(12.8, 7.3)],
        "i": [_vec(0.0, 0.0), _vec(0.0, 0.0)],
        "o": [_vec(0.0, 0.0), _vec(0.0, 0.0)],
    }


def static_prop(val):
    return {"a": 0, "k": val}


def keyframed_prop(keyframes: list[tuple[int, object]]):
    """Build a Lottie animated property with smooth cubic ease-in-out keyframes."""
    out = []
    for idx, (frame, value) in enumerate(keyframes):
        start_val = value if isinstance(value, list) else [value]
        entry: dict = {"t": frame, "s": start_val}
        if idx < len(keyframes) - 1:
            next_value = keyframes[idx + 1][1]
            end_val = next_value if isinstance(next_value, list) else [next_value]
            entry["e"] = end_val
            entry["i"] = {"x": [0.42], "y": [1.0]}
            entry["o"] = {"x": [0.58], "y": [0.0]}
        out.append(entry)
    return {"a": 1, "k": out}


def transform_block(
    anchor: list[float] | None = None,
    position=None,
    scale=None,
    rotation=None,
    opacity=None,
) -> dict:
    a = anchor if anchor is not None else [float(HOTSPOT_X), float(HOTSPOT_Y)]
    p = position if position is not None else static_prop([float(HOTSPOT_X), float(HOTSPOT_Y)])
    s = scale if scale is not None else static_prop([100, 100])
    r = rotation if rotation is not None else static_prop(0)
    o = opacity if opacity is not None else static_prop(100)
    return {
        "a": static_prop([_r(a[0]), _r(a[1])]),
        "p": p,
        "s": s,
        "r": r,
        "o": o,
    }


def path_item(name: str, vertices: dict) -> dict:
    return {"ty": "sh", "nm": name, "ks": static_prop(vertices)}


def ellipse_item(name: str, cx: float, cy: float, diameter: float) -> dict:
    return {
        "ty": "el",
        "nm": name,
        "p": static_prop([_r(cx), _r(cy)]),
        "s": static_prop([_r(diameter), _r(diameter)]),
    }


def rect_item(name: str, cx: float, cy: float, w: float, h: float, radius: float) -> dict:
    return {
        "ty": "rc",
        "nm": name,
        "p": static_prop([_r(cx), _r(cy)]),
        "s": static_prop([_r(w), _r(h)]),
        "r": static_prop(_r(radius)),
    }


def fill_item(name: str, color: list[float], opacity=None) -> dict:
    return {
        "ty": "fl",
        "nm": name,
        "c": static_prop(color),
        "o": opacity if opacity is not None else static_prop(100),
        "r": 1,
    }


def stroke_item(
    name: str,
    color: list[float],
    width: float,
    opacity=None,
    line_cap: int = 2,
    line_join: int = 2,
) -> dict:
    return {
        "ty": "st",
        "nm": name,
        "c": static_prop(color),
        "o": opacity if opacity is not None else static_prop(100),
        "w": static_prop(_r(width)),
        "lc": line_cap,
        "lj": line_join,
    }


def shape_layer(
    name: str,
    shapes: list[dict],
    ks: dict,
    op: int = 30,
) -> dict:
    return {
        "ty": 4,
        "ind": 1,
        "nm": name,
        "ip": 0,
        "op": op,
        "st": 0,
        "ks": ks,
        "shapes": shapes,
    }


def orb_center() -> tuple[float, float]:
    pt = _pt(14.2, 15.2)
    return pt[0], pt[1]


def build_cursor_layers(
    *,
    op: int = 30,
    cursor_ks: dict | None = None,
    orb_scale=None,
    orb_fill_color: list[float] | None = None,
    accent_layers_behind: list[dict] | None = None,
    accent_layers_front: list[dict] | None = None,
) -> list[dict]:
    """Assemble the sculpted Linger purple cursor layer stack (top-to-bottom)."""
    ks = cursor_ks or transform_block()
    ox, oy = orb_center()
    orb_d = 4.0 * CURSOR_SCALE  # r = 2 -> diameter = 4 in viewBox units

    halo_body_w = 2.9 * CURSOR_SCALE
    rim_body_w = (2.9 + 0.9) * CURSOR_SCALE
    glow_body_w = (2.9 + 2.3) * CURSOR_SCALE

    halo_orb_w = 2.4 * CURSOR_SCALE
    rim_orb_w = (2.4 + 0.9) * CURSOR_SCALE
    glow_orb_w = (2.4 + 2.1) * CURSOR_SCALE

    bevel_w = 0.95 * CURSOR_SCALE

    if cursor_ks is not None:
        orb_ks = ks
    else:
        orb_ks = transform_block(
            anchor=[ox, oy],
            position=static_prop([ox, oy]),
            scale=orb_scale if orb_scale is not None else static_prop([100, 100]),
        )

    orb_color = orb_fill_color or COLOR_PRIMARY

    layers: list[dict] = []

    if accent_layers_front:
        layers.extend(accent_layers_front)

    # 1. Topmost sculpted highlights: ridge bevel + subtle upper facet sheen.
    layers.append(
        shape_layer(
            "BevelRidge",
            [
                path_item("BevelPath", bevel_ridge_path()),
                stroke_item(
                    "BevelStroke",
                    COLOR_WHITE,
                    bevel_w,
                    opacity=static_prop(58),
                    line_cap=2,
                    line_join=2,
                ),
            ],
            ks,
            op=op,
        )
    )
    layers.append(
        shape_layer(
            "UpperFacetSheen",
            [
                path_item("FacetPath", upper_facet_path()),
                fill_item("FacetFill", COLOR_HIGHLIGHT, opacity=static_prop(46)),
            ],
            ks,
            op=op,
        )
    )

    # 2. Primary sculpted pointer fill (#8A56D6).
    layers.append(
        shape_layer(
            "PointerBodyFill",
            [
                path_item("BodyPath", pointer_body_path()),
                fill_item("BodyFill", COLOR_PRIMARY),
            ],
            ks,
            op=op,
        )
    )

    # 3. Floating orb highlight + fill (#8A56D6).
    layers.append(
        shape_layer(
            "OrbSpecHighlight",
            [
                ellipse_item("OrbDot", ox - 1.5, oy - 1.5, orb_d * 0.36),
                fill_item("OrbDotFill", COLOR_WHITE, opacity=static_prop(42)),
            ],
            orb_ks,
            op=op,
        )
    )
    layers.append(
        shape_layer(
            "FloatingOrbFill",
            [
                ellipse_item("OrbCircle", ox, oy, orb_d),
                fill_item("OrbFill", orb_color),
            ],
            orb_ks,
            op=op,
        )
    )

    # 4. Crisp pure white halo behind pointer body and floating orb.
    layers.append(
        shape_layer(
            "BodyWhiteHalo",
            [
                path_item("BodyHaloPath", pointer_body_path()),
                stroke_item("BodyHaloStroke", COLOR_WHITE, halo_body_w),
            ],
            ks,
            op=op,
        )
    )
    layers.append(
        shape_layer(
            "OrbWhiteHalo",
            [
                ellipse_item("OrbHaloCircle", ox, oy, orb_d),
                stroke_item("OrbHaloStroke", COLOR_WHITE, halo_orb_w),
            ],
            orb_ks,
            op=op,
        )
    )

    # 5. Subtle dark-violet outer shadow rim behind the white halo so the cursor
    #    stays crisp on both pure-white and dark surfaces.
    layers.append(
        shape_layer(
            "BodyDarkRim",
            [
                path_item("BodyRimPath", pointer_body_path(0.0, 0.9)),
                stroke_item(
                    "BodyRimStroke",
                    COLOR_RIM,
                    rim_body_w,
                    opacity=static_prop(34),
                ),
            ],
            ks,
            op=op,
        )
    )
    layers.append(
        shape_layer(
            "OrbDarkRim",
            [
                ellipse_item("OrbRimCircle", ox, oy + 0.9, orb_d),
                stroke_item(
                    "OrbRimStroke",
                    COLOR_RIM,
                    rim_orb_w,
                    opacity=static_prop(34),
                ),
            ],
            orb_ks,
            op=op,
        )
    )

    # 6. Soft purple ambient glow behind the cursor.
    layers.append(
        shape_layer(
            "BodyPurpleGlow",
            [
                path_item("BodyGlowPath", pointer_body_path(0.0, 1.0)),
                stroke_item(
                    "BodyGlowStroke",
                    COLOR_PRIMARY,
                    glow_body_w,
                    opacity=static_prop(18),
                ),
            ],
            ks,
            op=op,
        )
    )
    layers.append(
        shape_layer(
            "OrbPurpleGlow",
            [
                ellipse_item("OrbGlowCircle", ox, oy + 1.0, orb_d),
                stroke_item(
                    "OrbGlowStroke",
                    COLOR_PRIMARY,
                    glow_orb_w,
                    opacity=static_prop(18),
                ),
            ],
            orb_ks,
            op=op,
        )
    )

    if accent_layers_behind:
        layers.extend(accent_layers_behind)

    for idx, layer in enumerate(layers, start=1):
        layer["ind"] = idx
    return layers


def ring_layer(
    name: str,
    cx: float,
    cy: float,
    diameter: float,
    color: list[float],
    stroke_w: float,
    scale_kf,
    opacity_kf,
    op: int = 30,
) -> dict:
    return shape_layer(
        name,
        [
            ellipse_item(f"{name}Ellipse", cx, cy, diameter),
            stroke_item(f"{name}Stroke", color, stroke_w),
        ],
        transform_block(
            anchor=[cx, cy],
            position=static_prop([cx, cy]),
            scale=scale_kf,
            opacity=opacity_kf,
        ),
        op=op,
    )


def lottie_doc(name: str, layers: list[dict], op: int = 30) -> dict:
    return {
        "v": "5.9.0",
        "fr": FPS,
        "ip": 0,
        "op": op,
        "w": CANVAS_SIZE,
        "h": CANVAS_SIZE,
        "nm": name,
        "layers": layers,
    }


def make_animations() -> tuple[dict[str, dict], dict[str, int]]:
    """Build all 12 required action animations and their representative still frames."""
    ox, oy = orb_center()
    hx, hy = float(HOTSPOT_X), float(HOTSPOT_Y)
    animations: dict[str, dict] = {}
    still_frames: dict[str, int] = {}

    # 1. idle: calm breathing on the floating orb.
    animations["idle"] = lottie_doc(
        "idle",
        build_cursor_layers(
            op=30,
            orb_scale=keyframed_prop([(0, [100, 100]), (15, [106, 106]), (30, [100, 100])]),
        ),
        op=30,
    )
    still_frames["idle"] = 0

    # 2. observe: soft #A57AF2 pulse ring radiating from the orb.
    observe_ring = ring_layer(
        "ObservePulse",
        ox,
        oy,
        44.0,
        COLOR_HIGHLIGHT,
        3.2,
        keyframed_prop([(0, [52, 52]), (18, [118, 118]), (30, [132, 132])]),
        keyframed_prop([(0, 0), (5, 86), (25, 0), (30, 0)]),
    )
    observe_halo = ring_layer(
        "ObserveHalo",
        ox,
        oy,
        44.0,
        COLOR_WHITE,
        5.8,
        keyframed_prop([(0, [52, 52]), (18, [118, 118]), (30, [132, 132])]),
        keyframed_prop([(0, 0), (5, 56), (25, 0), (30, 0)]),
    )
    animations["observe"] = lottie_doc(
        "observe",
        build_cursor_layers(
            op=30,
            orb_scale=keyframed_prop([(0, [100, 100]), (10, [114, 114]), (30, [100, 100])]),
            orb_fill_color=COLOR_HIGHLIGHT,
            accent_layers_behind=[observe_ring, observe_halo],
        ),
        op=30,
    )
    still_frames["observe"] = 12

    # 3. click: scale 100 -> 86 -> 100 squish + expanding #8A56D6 ripple from hotspot.
    click_ks = transform_block(
        anchor=[hx, hy],
        position=static_prop([hx, hy]),
        scale=keyframed_prop([(0, [100, 100]), (5, [86, 86]), (14, [102, 102]), (20, [100, 100])]),
    )
    click_ripple_outer = ring_layer(
        "ClickRipple",
        hx,
        hy,
        46.0,
        COLOR_PRIMARY,
        3.4,
        keyframed_prop([(0, [18, 18]), (5, [48, 48]), (18, [100, 100]), (20, [106, 106])]),
        keyframed_prop([(0, 0), (3, 95), (15, 22), (20, 0)]),
        op=20,
    )
    click_ripple_halo = ring_layer(
        "ClickRippleHalo",
        hx,
        hy,
        46.0,
        COLOR_WHITE,
        6.4,
        keyframed_prop([(0, [18, 18]), (5, [48, 48]), (18, [100, 100]), (20, [106, 106])]),
        keyframed_prop([(0, 0), (3, 64), (15, 10), (20, 0)]),
        op=20,
    )
    click_core = shape_layer(
        "ClickCore",
        [
            ellipse_item("ClickCoreEllipse", hx, hy, 18.0),
            fill_item("ClickCoreFill", COLOR_HIGHLIGHT),
        ],
        transform_block(
            anchor=[hx, hy],
            position=static_prop([hx, hy]),
            scale=keyframed_prop([(0, [30, 30]), (5, [90, 90]), (12, [110, 110])]),
            opacity=keyframed_prop([(0, 0), (3, 62), (12, 0), (20, 0)]),
        ),
        op=20,
    )
    animations["click"] = lottie_doc(
        "click",
        build_cursor_layers(
            op=20,
            cursor_ks=click_ks,
            accent_layers_behind=[click_ripple_outer, click_ripple_halo, click_core],
        ),
        op=20,
    )
    still_frames["click"] = 5

    # 4. drag: engaged slight press + subtle grip ring around the orb.
    drag_ks = transform_block(
        anchor=[hx, hy],
        position=static_prop([hx, hy]),
        scale=keyframed_prop([(0, [94, 94]), (15, [91, 91]), (30, [94, 94])]),
        rotation=keyframed_prop([(0, -3), (15, -5), (30, -3)]),
    )
    drag_ring = ring_layer(
        "DragGrip",
        ox,
        oy,
        24.0,
        COLOR_DEEP,
        3.2,
        keyframed_prop([(0, [92, 92]), (15, [104, 104]), (30, [92, 92])]),
        static_prop(78),
    )
    animations["drag"] = lottie_doc(
        "drag",
        build_cursor_layers(
            op=30,
            cursor_ks=drag_ks,
            orb_fill_color=COLOR_DEEP,
            accent_layers_behind=[drag_ring],
        ),
        op=30,
    )
    still_frames["drag"] = 8

    # 5. scroll: gentle vertical bob + compact purple scroll pill indicator.
    scroll_ks = transform_block(
        anchor=[hx, hy],
        position=keyframed_prop(
            [
                (0, [hx, hy]),
                (8, [hx, hy - 2.5]),
                (22, [hx, hy + 2.5]),
                (30, [hx, hy]),
            ]
        ),
    )
    pill_x = ox + 22.0
    pill_y = oy + 4.0
    scroll_thumb = shape_layer(
        "ScrollThumb",
        [
            ellipse_item("ThumbDot", pill_x, pill_y, 4.6),
            fill_item("ThumbFill", COLOR_WHITE),
        ],
        transform_block(
            anchor=[pill_x, pill_y],
            position=keyframed_prop(
                [
                    (0, [pill_x, pill_y - 4.0]),
                    (15, [pill_x, pill_y + 4.0]),
                    (30, [pill_x, pill_y - 4.0]),
                ]
            ),
        ),
        op=30,
    )
    scroll_track = shape_layer(
        "ScrollTrack",
        [
            rect_item("TrackRect", pill_x, pill_y, 8.0, 20.0, 4.0),
            fill_item("TrackFill", COLOR_PRIMARY, opacity=static_prop(88)),
        ],
        transform_block([0.0, 0.0], static_prop([0.0, 0.0])),
        op=30,
    )
    scroll_track_halo = shape_layer(
        "ScrollTrackHalo",
        [
            rect_item("TrackHaloRect", pill_x, pill_y, 8.0, 20.0, 4.0),
            stroke_item("TrackHaloStroke", COLOR_WHITE, 4.0),
        ],
        transform_block([0.0, 0.0], static_prop([0.0, 0.0])),
        op=30,
    )
    animations["scroll"] = lottie_doc(
        "scroll",
        build_cursor_layers(
            op=30,
            cursor_ks=scroll_ks,
            accent_layers_behind=[scroll_thumb, scroll_track, scroll_track_halo],
        ),
        op=30,
    )
    still_frames["scroll"] = 8

    # 6. text: subtle pulsing purple text caret bar beside the orb.
    caret_x = ox + 22.0
    caret_y = oy + 4.0
    caret_ks = transform_block(
        anchor=[caret_x, caret_y],
        position=static_prop([caret_x, caret_y]),
        opacity=keyframed_prop([(0, 100), (14, 28), (28, 100), (30, 100)]),
    )
    text_caret_bar = shape_layer(
        "CaretBar",
        [
            rect_item("CaretBarRect", caret_x, caret_y, 4.4, 22.0, 2.2),
            fill_item("CaretBarFill", COLOR_HIGHLIGHT),
        ],
        caret_ks,
        op=30,
    )
    text_caret_halo = shape_layer(
        "CaretHalo",
        [
            rect_item("CaretHaloRect", caret_x, caret_y, 4.4, 22.0, 2.2),
            stroke_item("CaretHaloStroke", COLOR_WHITE, 4.0),
        ],
        caret_ks,
        op=30,
    )
    animations["text"] = lottie_doc(
        "text",
        build_cursor_layers(op=30, accent_layers_behind=[text_caret_bar, text_caret_halo]),
        op=30,
    )
    still_frames["text"] = 0

    # 7. key: crisp rhythmic pulse ring on the orb representing keystrokes.
    key_ring = ring_layer(
        "KeyPulse",
        ox,
        oy,
        28.0,
        COLOR_HIGHLIGHT,
        3.2,
        keyframed_prop([(0, [72, 72]), (8, [118, 118]), (18, [72, 72]), (30, [72, 72])]),
        keyframed_prop([(0, 30), (6, 95), (18, 20), (30, 30)]),
    )
    animations["key"] = lottie_doc(
        "key",
        build_cursor_layers(
            op=30,
            orb_scale=keyframed_prop([(0, [100, 100]), (6, [120, 120]), (14, [100, 100]), (30, [100, 100])]),
            accent_layers_behind=[key_ring],
        ),
        op=30,
    )
    still_frames["key"] = 6

    # 8. navigate: subtle forward tilt + expanding directional halo.
    nav_ks = transform_block(
        anchor=[hx, hy],
        position=static_prop([hx, hy]),
        rotation=keyframed_prop([(0, 0), (12, 4.5), (30, 0)]),
    )
    nav_ring = ring_layer(
        "NavigatePulse",
        ox,
        oy,
        32.0,
        COLOR_DARK_BRIGHT,
        2.8,
        keyframed_prop([(0, [60, 60]), (16, [116, 116]), (30, [128, 128])]),
        keyframed_prop([(0, 10), (6, 80), (26, 0), (30, 0)]),
    )
    animations["navigate"] = lottie_doc(
        "navigate",
        build_cursor_layers(op=30, cursor_ks=nav_ks, accent_layers_behind=[nav_ring]),
        op=30,
    )
    still_frames["navigate"] = 10

    # 9. app: crisp mini rounded window badge next to the orb.
    app_x = ox + 22.0
    app_y = oy + 4.0
    app_ks = transform_block(
        anchor=[app_x, app_y],
        position=static_prop([app_x, app_y]),
        scale=keyframed_prop([(0, [94, 94]), (15, [104, 104]), (30, [94, 94])]),
    )
    app_bar = shape_layer(
        "AppBadgeBar",
        [
            rect_item("AppBar", app_x, app_y - 3.2, 10.0, 2.2, 1.0),
            fill_item("AppBarFill", COLOR_WHITE, opacity=static_prop(90)),
        ],
        app_ks,
        op=30,
    )
    app_fill = shape_layer(
        "AppBadgeFill",
        [
            rect_item("AppRect", app_x, app_y, 16.0, 13.0, 3.5),
            fill_item("AppFill", COLOR_PRIMARY),
        ],
        app_ks,
        op=30,
    )
    app_halo = shape_layer(
        "AppBadgeHalo",
        [
            rect_item("AppHaloRect", app_x, app_y, 16.0, 13.0, 3.5),
            stroke_item("AppHaloStroke", COLOR_WHITE, 4.0),
        ],
        app_ks,
        op=30,
    )
    animations["app"] = lottie_doc(
        "app",
        build_cursor_layers(op=30, accent_layers_behind=[app_bar, app_fill, app_halo]),
        op=30,
    )
    still_frames["app"] = 12

    # 10. transfer: subtle dual pulsing transfer dots beside the orb.
    transfer_ks = transform_block(
        anchor=[ox + 18.0, oy - 2.0],
        position=static_prop([ox + 18.0, oy - 2.0]),
        opacity=keyframed_prop([(0, 95), (15, 55), (30, 95)]),
    )
    dot_a = shape_layer(
        "TransferDotA",
        [
            ellipse_item("DotAC", ox + 15.0, oy - 7.0, 7.2),
            fill_item("DotAF", COLOR_HIGHLIGHT),
        ],
        transfer_ks,
        op=30,
    )
    dot_a_halo = shape_layer(
        "TransferDotAHalo",
        [
            ellipse_item("DotAHaloC", ox + 15.0, oy - 7.0, 7.2),
            stroke_item("DotAHaloS", COLOR_WHITE, 3.2),
        ],
        transfer_ks,
        op=30,
    )
    dot_b = shape_layer(
        "TransferDotB",
        [
            ellipse_item("DotBC", ox + 21.0, oy + 3.0, 6.2),
            fill_item("DotBF", COLOR_PRIMARY),
        ],
        transfer_ks,
        op=30,
    )
    dot_b_halo = shape_layer(
        "TransferDotBHalo",
        [
            ellipse_item("DotBHaloC", ox + 21.0, oy + 3.0, 6.2),
            stroke_item("DotBHaloS", COLOR_WHITE, 3.0),
        ],
        transfer_ks,
        op=30,
    )
    animations["transfer"] = lottie_doc(
        "transfer",
        build_cursor_layers(
            op=30,
            accent_layers_behind=[dot_a, dot_a_halo, dot_b, dot_b_halo],
        ),
        op=30,
    )
    still_frames["transfer"] = 0

    # 11. record: steady Linger purple active recording halo around the orb.
    rec_ring = ring_layer(
        "RecordPulse",
        ox,
        oy,
        30.0,
        COLOR_HIGHLIGHT,
        3.6,
        keyframed_prop([(0, [78, 78]), (15, [118, 118]), (30, [78, 78])]),
        keyframed_prop([(0, 88), (15, 36), (30, 88)]),
    )
    animations["record"] = lottie_doc(
        "record",
        build_cursor_layers(
            op=30,
            orb_fill_color=COLOR_HIGHLIGHT,
            accent_layers_behind=[rec_ring],
        ),
        op=30,
    )
    still_frames["record"] = 6

    # 12. system: calm ambient halo breathing.
    sys_ring = ring_layer(
        "SystemHalo",
        ox,
        oy,
        26.0,
        COLOR_PRIMARY,
        2.8,
        keyframed_prop([(0, [86, 86]), (15, [108, 108]), (30, [86, 86])]),
        keyframed_prop([(0, 52), (15, 84), (30, 52)]),
    )
    animations["system"] = lottie_doc(
        "system",
        build_cursor_layers(op=30, accent_layers_behind=[sys_ring]),
        op=30,
    )
    still_frames["system"] = 10

    return animations, still_frames


def write_dotlottie(output_path: str) -> None:
    animations, still_frames = make_animations()

    dotlottie_manifest = {
        "animations": [{"id": action} for action in ACTIONS],
    }

    theme_manifest = {
        "schema": "cua.cursor-theme/2",
        "id": THEME_ID,
        "name": THEME_NAME,
        "version": THEME_VERSION,
        "author": "Linger",
        "license": "MIT",
        "compatibility": {
            "profile": "cua-driver-actions-v2",
            "semantics": 2,
        },
        "canvas": {
            "width": CANVAS_SIZE,
            "height": CANVAS_SIZE,
            "fps": FPS,
        },
        "hotspot": {
            "x": HOTSPOT_X,
            "y": HOTSPOT_Y,
        },
        "actions": {
            action: {
                "animation": action,
                "still_frame": still_frames[action],
            }
            for action in ACTIONS
        },
    }

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        entries: list[tuple[str, dict]] = [
            ("manifest.json", dotlottie_manifest),
            ("cua/theme.json", theme_manifest),
            *[(f"a/{action}.json", animations[action]) for action in ACTIONS],
        ]
        for entry_name, payload in entries:
            info = zipfile.ZipInfo(entry_name, date_time=ZIP_TIMESTAMP)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
            archive.writestr(info, raw)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Generate and optionally compile the Linger purple cua-driver cursor theme."
    )
    parser.add_argument(
        "--lottie-out",
        help="Optional path to keep the generated .lottie source archive.",
    )
    parser.add_argument(
        "--output",
        default=os.path.join(
            os.path.dirname(os.path.abspath(__file__)),
            "..",
            "assets",
            "cursor-themes",
            f"{THEME_ID}.cua-theme",
        ),
        help="Destination path for the compiled .cua-theme artifact.",
    )
    parser.add_argument(
        "--cua-driver",
        help="Path to cua-driver executable used to validate and compile the .lottie archive.",
    )
    parser.add_argument(
        "--preview-dir",
        help="Optional directory to render preview PNGs via `cua-driver cursor-theme preview`.",
    )
    args = parser.parse_args()

    with tempfile.TemporaryDirectory(prefix="linger-cursor-theme-") as tmp:
        lottie_path = args.lottie_out or os.path.join(tmp, f"{THEME_ID}.lottie")
        write_dotlottie(lottie_path)
        if not args.cua_driver:
            if not args.lottie_out:
                print(
                    "Wrote source archive to temporary path only; pass --cua-driver or --lottie-out.",
                    file=sys.stderr,
                )
                return 2
            print(f"Generated {lottie_path}")
            return 0

        os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
        subprocess.run([args.cua_driver, "cursor-theme", "validate", lottie_path], check=True)
        subprocess.run(
            [args.cua_driver, "cursor-theme", "build", lottie_path, "--output", args.output],
            check=True,
        )
        subprocess.run([args.cua_driver, "cursor-theme", "inspect", args.output, "--json"], check=True)
        if args.preview_dir:
            os.makedirs(args.preview_dir, exist_ok=True)
            subprocess.run(
                [args.cua_driver, "cursor-theme", "preview", args.output, "--output", args.preview_dir],
                check=True,
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
