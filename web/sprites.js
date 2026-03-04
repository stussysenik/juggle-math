// sprites.js -- Procedural sprite atlas generator for retro juggling simulator
// Generates a 256x256 pixel texture atlas on an OffscreenCanvas containing:
//   Row 0:    8 ball sprites (16x16 each)
//   Row 1:    8 ball glow sprites (16x16 each)
//   Row 2:    4 hand sprites (16x16 each)
//   Row 3:    (unused/reserved)
//   Rows 4-9: Bitmap font, 96 printable ASCII chars (8x8 each, 16 per row)
//
// The atlas is intended to be uploaded as a WebGL texture or drawn via
// canvas drawImage using the UV helpers returned by generateSpriteAtlas().

(function () {
    "use strict";

    // -----------------------------------------------------------------------
    // CONSTANTS
    // -----------------------------------------------------------------------
    const SIZE = 256;           // atlas dimensions (square)
    const CELL = 16;            // sprite cell size for balls/hands
    const FONT_W = 8;           // character width
    const FONT_H = 8;           // character height
    const FONT_COLS = 16;       // characters per row in the atlas
    const FONT_START_ROW = 4;   // first atlas row (in 16px rows) used for font

    // Ball palette -- 8 classic retro colours
    const BALL_COLORS = [
        "#FF4444",  // 0 Red
        "#4488FF",  // 1 Blue
        "#44FF44",  // 2 Green
        "#FFFF44",  // 3 Yellow
        "#44FFFF",  // 4 Cyan
        "#FF44FF",  // 5 Magenta
        "#FF8844",  // 6 Orange
        "#FFFFFF",  // 7 White
    ];

    // -----------------------------------------------------------------------
    // BITMAP FONT DATA  (CP437 / VGA-style 8x8)
    // 96 printable ASCII characters, codes 32 (space) through 126 (~).
    // Each entry is an array of 8 bytes; each byte encodes one row of 8 pixels
    // with MSB = leftmost pixel.
    // -----------------------------------------------------------------------
    const FONT_DATA = {
        // 0x20  space
        32: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        // 0x21  !
        33: [0x18, 0x3C, 0x3C, 0x18, 0x18, 0x00, 0x18, 0x00],
        // 0x22  "
        34: [0x6C, 0x6C, 0x24, 0x00, 0x00, 0x00, 0x00, 0x00],
        // 0x23  #
        35: [0x6C, 0x6C, 0xFE, 0x6C, 0xFE, 0x6C, 0x6C, 0x00],
        // 0x24  $
        36: [0x18, 0x7E, 0xC0, 0x7C, 0x06, 0xFC, 0x18, 0x00],
        // 0x25  %
        37: [0x00, 0xC6, 0xCC, 0x18, 0x30, 0x66, 0xC6, 0x00],
        // 0x26  &
        38: [0x38, 0x6C, 0x38, 0x76, 0xDC, 0xCC, 0x76, 0x00],
        // 0x27  '
        39: [0x18, 0x18, 0x30, 0x00, 0x00, 0x00, 0x00, 0x00],
        // 0x28  (
        40: [0x0C, 0x18, 0x30, 0x30, 0x30, 0x18, 0x0C, 0x00],
        // 0x29  )
        41: [0x30, 0x18, 0x0C, 0x0C, 0x0C, 0x18, 0x30, 0x00],
        // 0x2A  *
        42: [0x00, 0x66, 0x3C, 0xFF, 0x3C, 0x66, 0x00, 0x00],
        // 0x2B  +
        43: [0x00, 0x18, 0x18, 0x7E, 0x18, 0x18, 0x00, 0x00],
        // 0x2C  ,
        44: [0x00, 0x00, 0x00, 0x00, 0x00, 0x18, 0x18, 0x30],
        // 0x2D  -
        45: [0x00, 0x00, 0x00, 0x7E, 0x00, 0x00, 0x00, 0x00],
        // 0x2E  .
        46: [0x00, 0x00, 0x00, 0x00, 0x00, 0x18, 0x18, 0x00],
        // 0x2F  /
        47: [0x06, 0x0C, 0x18, 0x30, 0x60, 0xC0, 0x80, 0x00],
        // 0x30  0
        48: [0x7C, 0xCE, 0xDE, 0xF6, 0xE6, 0xC6, 0x7C, 0x00],
        // 0x31  1
        49: [0x18, 0x38, 0x18, 0x18, 0x18, 0x18, 0x7E, 0x00],
        // 0x32  2
        50: [0x7C, 0xC6, 0x06, 0x1C, 0x30, 0x60, 0xFE, 0x00],
        // 0x33  3
        51: [0x7C, 0xC6, 0x06, 0x3C, 0x06, 0xC6, 0x7C, 0x00],
        // 0x34  4
        52: [0x1C, 0x3C, 0x6C, 0xCC, 0xFE, 0x0C, 0x0C, 0x00],
        // 0x35  5
        53: [0xFE, 0xC0, 0xFC, 0x06, 0x06, 0xC6, 0x7C, 0x00],
        // 0x36  6
        54: [0x38, 0x60, 0xC0, 0xFC, 0xC6, 0xC6, 0x7C, 0x00],
        // 0x37  7
        55: [0xFE, 0xC6, 0x0C, 0x18, 0x30, 0x30, 0x30, 0x00],
        // 0x38  8
        56: [0x7C, 0xC6, 0xC6, 0x7C, 0xC6, 0xC6, 0x7C, 0x00],
        // 0x39  9
        57: [0x7C, 0xC6, 0xC6, 0x7E, 0x06, 0x0C, 0x78, 0x00],
        // 0x3A  :
        58: [0x00, 0x18, 0x18, 0x00, 0x00, 0x18, 0x18, 0x00],
        // 0x3B  ;
        59: [0x00, 0x18, 0x18, 0x00, 0x00, 0x18, 0x18, 0x30],
        // 0x3C  <
        60: [0x0C, 0x18, 0x30, 0x60, 0x30, 0x18, 0x0C, 0x00],
        // 0x3D  =
        61: [0x00, 0x00, 0x7E, 0x00, 0x7E, 0x00, 0x00, 0x00],
        // 0x3E  >
        62: [0x60, 0x30, 0x18, 0x0C, 0x18, 0x30, 0x60, 0x00],
        // 0x3F  ?
        63: [0x7C, 0xC6, 0x0C, 0x18, 0x18, 0x00, 0x18, 0x00],
        // 0x40  @
        64: [0x7C, 0xC6, 0xDE, 0xDE, 0xDE, 0xC0, 0x78, 0x00],
        // 0x41  A
        65: [0x38, 0x6C, 0xC6, 0xC6, 0xFE, 0xC6, 0xC6, 0x00],
        // 0x42  B
        66: [0xFC, 0xC6, 0xC6, 0xFC, 0xC6, 0xC6, 0xFC, 0x00],
        // 0x43  C
        67: [0x7C, 0xC6, 0xC0, 0xC0, 0xC0, 0xC6, 0x7C, 0x00],
        // 0x44  D
        68: [0xF8, 0xCC, 0xC6, 0xC6, 0xC6, 0xCC, 0xF8, 0x00],
        // 0x45  E
        69: [0xFE, 0xC0, 0xC0, 0xF8, 0xC0, 0xC0, 0xFE, 0x00],
        // 0x46  F
        70: [0xFE, 0xC0, 0xC0, 0xF8, 0xC0, 0xC0, 0xC0, 0x00],
        // 0x47  G
        71: [0x7C, 0xC6, 0xC0, 0xCE, 0xC6, 0xC6, 0x7E, 0x00],
        // 0x48  H
        72: [0xC6, 0xC6, 0xC6, 0xFE, 0xC6, 0xC6, 0xC6, 0x00],
        // 0x49  I
        73: [0x7E, 0x18, 0x18, 0x18, 0x18, 0x18, 0x7E, 0x00],
        // 0x4A  J
        74: [0x1E, 0x06, 0x06, 0x06, 0xC6, 0xC6, 0x7C, 0x00],
        // 0x4B  K
        75: [0xC6, 0xCC, 0xD8, 0xF0, 0xD8, 0xCC, 0xC6, 0x00],
        // 0x4C  L
        76: [0xC0, 0xC0, 0xC0, 0xC0, 0xC0, 0xC0, 0xFE, 0x00],
        // 0x4D  M
        77: [0xC6, 0xEE, 0xFE, 0xD6, 0xC6, 0xC6, 0xC6, 0x00],
        // 0x4E  N
        78: [0xC6, 0xE6, 0xF6, 0xDE, 0xCE, 0xC6, 0xC6, 0x00],
        // 0x4F  O
        79: [0x7C, 0xC6, 0xC6, 0xC6, 0xC6, 0xC6, 0x7C, 0x00],
        // 0x50  P
        80: [0xFC, 0xC6, 0xC6, 0xFC, 0xC0, 0xC0, 0xC0, 0x00],
        // 0x51  Q
        81: [0x7C, 0xC6, 0xC6, 0xC6, 0xD6, 0xDE, 0x7C, 0x06],
        // 0x52  R
        82: [0xFC, 0xC6, 0xC6, 0xFC, 0xD8, 0xCC, 0xC6, 0x00],
        // 0x53  S
        83: [0x7C, 0xC6, 0xC0, 0x7C, 0x06, 0xC6, 0x7C, 0x00],
        // 0x54  T
        84: [0xFE, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x00],
        // 0x55  U
        85: [0xC6, 0xC6, 0xC6, 0xC6, 0xC6, 0xC6, 0x7C, 0x00],
        // 0x56  V
        86: [0xC6, 0xC6, 0xC6, 0xC6, 0x6C, 0x38, 0x10, 0x00],
        // 0x57  W
        87: [0xC6, 0xC6, 0xC6, 0xD6, 0xFE, 0xEE, 0xC6, 0x00],
        // 0x58  X
        88: [0xC6, 0xC6, 0x6C, 0x38, 0x6C, 0xC6, 0xC6, 0x00],
        // 0x59  Y
        89: [0xC6, 0xC6, 0x6C, 0x38, 0x18, 0x18, 0x18, 0x00],
        // 0x5A  Z
        90: [0xFE, 0x06, 0x0C, 0x18, 0x30, 0x60, 0xFE, 0x00],
        // 0x5B  [
        91: [0x3C, 0x30, 0x30, 0x30, 0x30, 0x30, 0x3C, 0x00],
        // 0x5C  backslash
        92: [0xC0, 0x60, 0x30, 0x18, 0x0C, 0x06, 0x02, 0x00],
        // 0x5D  ]
        93: [0x3C, 0x0C, 0x0C, 0x0C, 0x0C, 0x0C, 0x3C, 0x00],
        // 0x5E  ^
        94: [0x10, 0x38, 0x6C, 0xC6, 0x00, 0x00, 0x00, 0x00],
        // 0x5F  _
        95: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFE],
        // 0x60  `
        96: [0x30, 0x18, 0x0C, 0x00, 0x00, 0x00, 0x00, 0x00],
        // 0x61  a
        97: [0x00, 0x00, 0x7C, 0x06, 0x7E, 0xC6, 0x7E, 0x00],
        // 0x62  b
        98: [0xC0, 0xC0, 0xFC, 0xC6, 0xC6, 0xC6, 0xFC, 0x00],
        // 0x63  c
        99: [0x00, 0x00, 0x7C, 0xC6, 0xC0, 0xC6, 0x7C, 0x00],
        // 0x64  d
        100: [0x06, 0x06, 0x7E, 0xC6, 0xC6, 0xC6, 0x7E, 0x00],
        // 0x65  e
        101: [0x00, 0x00, 0x7C, 0xC6, 0xFE, 0xC0, 0x7C, 0x00],
        // 0x66  f
        102: [0x1C, 0x36, 0x30, 0x7C, 0x30, 0x30, 0x30, 0x00],
        // 0x67  g
        103: [0x00, 0x00, 0x7E, 0xC6, 0xC6, 0x7E, 0x06, 0x7C],
        // 0x68  h
        104: [0xC0, 0xC0, 0xFC, 0xC6, 0xC6, 0xC6, 0xC6, 0x00],
        // 0x69  i
        105: [0x18, 0x00, 0x38, 0x18, 0x18, 0x18, 0x3C, 0x00],
        // 0x6A  j
        106: [0x06, 0x00, 0x06, 0x06, 0x06, 0xC6, 0xC6, 0x7C],
        // 0x6B  k
        107: [0xC0, 0xC0, 0xCC, 0xD8, 0xF0, 0xD8, 0xCC, 0x00],
        // 0x6C  l
        108: [0x38, 0x18, 0x18, 0x18, 0x18, 0x18, 0x3C, 0x00],
        // 0x6D  m
        109: [0x00, 0x00, 0xCC, 0xFE, 0xD6, 0xC6, 0xC6, 0x00],
        // 0x6E  n
        110: [0x00, 0x00, 0xFC, 0xC6, 0xC6, 0xC6, 0xC6, 0x00],
        // 0x6F  o
        111: [0x00, 0x00, 0x7C, 0xC6, 0xC6, 0xC6, 0x7C, 0x00],
        // 0x70  p
        112: [0x00, 0x00, 0xFC, 0xC6, 0xC6, 0xFC, 0xC0, 0xC0],
        // 0x71  q
        113: [0x00, 0x00, 0x7E, 0xC6, 0xC6, 0x7E, 0x06, 0x06],
        // 0x72  r
        114: [0x00, 0x00, 0xDC, 0xE6, 0xC0, 0xC0, 0xC0, 0x00],
        // 0x73  s
        115: [0x00, 0x00, 0x7E, 0xC0, 0x7C, 0x06, 0xFC, 0x00],
        // 0x74  t
        116: [0x30, 0x30, 0x7C, 0x30, 0x30, 0x36, 0x1C, 0x00],
        // 0x75  u
        117: [0x00, 0x00, 0xC6, 0xC6, 0xC6, 0xC6, 0x7E, 0x00],
        // 0x76  v
        118: [0x00, 0x00, 0xC6, 0xC6, 0x6C, 0x38, 0x10, 0x00],
        // 0x77  w
        119: [0x00, 0x00, 0xC6, 0xC6, 0xD6, 0xFE, 0x6C, 0x00],
        // 0x78  x
        120: [0x00, 0x00, 0xC6, 0x6C, 0x38, 0x6C, 0xC6, 0x00],
        // 0x79  y
        121: [0x00, 0x00, 0xC6, 0xC6, 0xC6, 0x7E, 0x06, 0x7C],
        // 0x7A  z
        122: [0x00, 0x00, 0xFE, 0x0C, 0x38, 0x60, 0xFE, 0x00],
        // 0x7B  {
        123: [0x0E, 0x18, 0x18, 0x70, 0x18, 0x18, 0x0E, 0x00],
        // 0x7C  |
        124: [0x18, 0x18, 0x18, 0x00, 0x18, 0x18, 0x18, 0x00],
        // 0x7D  }
        125: [0x70, 0x18, 0x18, 0x0E, 0x18, 0x18, 0x70, 0x00],
        // 0x7E  ~
        126: [0x76, 0xDC, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    };

    // -----------------------------------------------------------------------
    // HELPER: Parse a hex colour string into {r, g, b}
    // -----------------------------------------------------------------------
    function hexToRGB(hex) {
        const v = parseInt(hex.slice(1), 16);
        return {
            r: (v >> 16) & 0xFF,
            g: (v >> 8) & 0xFF,
            b: v & 0xFF,
        };
    }

    // -----------------------------------------------------------------------
    // DRAW: Ball sprite (16x16) at atlas position (ox, oy)
    //
    // Draws a filled pixel-art circle with a specular highlight dot to give a
    // faux-3D appearance.  The circle is centered in the 16x16 cell with a
    // radius of ~6 pixels, producing slightly aliased edges typical of retro
    // sprite art.
    // -----------------------------------------------------------------------
    function drawBall(ctx, ox, oy, color) {
        const { r, g, b } = hexToRGB(color);
        const cx = 7.5;   // center of the 16px cell (0-indexed, between pixels)
        const cy = 7.5;
        const radius = 6;

        for (let y = 0; y < 16; y++) {
            for (let x = 0; x < 16; x++) {
                const dx = x - cx;
                const dy = y - cy;
                const dist = Math.sqrt(dx * dx + dy * dy);

                if (dist <= radius) {
                    // Simple Lambert-ish shading: light from top-left
                    // Normalised distance from center (0 at center, 1 at edge)
                    const nd = dist / radius;
                    // Directional factor (brighter toward top-left)
                    const lightX = -0.5;
                    const lightY = -0.6;
                    const dot = Math.max(0, -(dx / radius) * lightX + -(dy / radius) * lightY);
                    // Combine ambient + diffuse
                    const shade = 0.55 + 0.45 * dot;

                    const pr = Math.min(255, Math.round(r * shade));
                    const pg = Math.min(255, Math.round(g * shade));
                    const pb = Math.min(255, Math.round(b * shade));

                    ctx.fillStyle = `rgb(${pr},${pg},${pb})`;
                    ctx.fillRect(ox + x, oy + y, 1, 1);
                }
            }
        }

        // Specular highlight -- a small bright spot near top-left
        const hlPixels = [
            [5, 4],
            [6, 4],
            [5, 5],
        ];
        for (const [hx, hy] of hlPixels) {
            // Blend towards white
            const hr = Math.min(255, r + Math.round((255 - r) * 0.8));
            const hg = Math.min(255, g + Math.round((255 - g) * 0.8));
            const hb = Math.min(255, b + Math.round((255 - b) * 0.8));
            ctx.fillStyle = `rgb(${hr},${hg},${hb})`;
            ctx.fillRect(ox + hx, oy + hy, 1, 1);
        }
        // Tiny pure white specular point
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(ox + 5, oy + 4, 1, 1);
    }

    // -----------------------------------------------------------------------
    // DRAW: Ball glow sprite (16x16) at atlas position (ox, oy)
    //
    // Similar to the ball but with a larger, softer circle (radius ~7) and
    // alpha that fades toward the edges, creating a glow/trail effect.
    // -----------------------------------------------------------------------
    function drawBallGlow(ctx, ox, oy, color) {
        const { r, g, b } = hexToRGB(color);
        const cx = 7.5;
        const cy = 7.5;
        const radius = 7;

        for (let y = 0; y < 16; y++) {
            for (let x = 0; x < 16; x++) {
                const dx = x - cx;
                const dy = y - cy;
                const dist = Math.sqrt(dx * dx + dy * dy);

                if (dist <= radius) {
                    // Alpha fades smoothly from center to edge
                    const nd = dist / radius;
                    const alpha = Math.max(0, 1.0 - nd * nd); // quadratic falloff
                    // Slightly dimmer base colour
                    const dimFactor = 0.7;
                    const pr = Math.min(255, Math.round(r * dimFactor));
                    const pg = Math.min(255, Math.round(g * dimFactor));
                    const pb = Math.min(255, Math.round(b * dimFactor));

                    ctx.fillStyle = `rgba(${pr},${pg},${pb},${alpha.toFixed(3)})`;
                    ctx.fillRect(ox + x, oy + y, 1, 1);
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // DRAW: Hand sprites (16x16)
    //
    // Simple pixel-art hands in a skin tone.  We define the shapes as arrays
    // of rows, each row being a hex mask (16 bits = 16 pixels wide, but we
    // only really use the central portion).
    // -----------------------------------------------------------------------
    const SKIN      = "#E8B88A";
    const SKIN_DARK = "#C4915F";

    // Left hand open -- palm facing up, fingers spread
    // Each element is a string of 16 chars: '#' = skin, '.' = transparent,
    // 'd' = dark/shadow
    const LEFT_HAND_OPEN = [
        "................",
        "...#..#..#......",
        "...#..#..#..#...",
        "...#..#..#..#...",
        "...#..#..#..#...",
        "...####..####...",
        "..d#########....",
        "..d##########...",
        "..d##########...",
        "...##########...",
        "...#########....",
        "....########....",
        "....d######.....",
        ".....d#####.....",
        "......d####.....",
        "................",
    ];

    // Left hand closed -- fist shape for catching
    const LEFT_HAND_CLOSED = [
        "................",
        "................",
        "................",
        "....########....",
        "...d########....",
        "...d#########...",
        "..d##########...",
        "..d##########...",
        "..d##########...",
        "...##########...",
        "...d#########...",
        "....########....",
        "....d######.....",
        ".....d#####.....",
        "................",
        "................",
    ];

    // Mirror a hand pattern horizontally for right-hand versions
    function mirrorPattern(pattern) {
        return pattern.map(function (row) {
            return row.split("").reverse().join("");
        });
    }

    function drawHandSprite(ctx, ox, oy, pattern) {
        for (let y = 0; y < pattern.length; y++) {
            const row = pattern[y];
            for (let x = 0; x < row.length; x++) {
                const ch = row[x];
                if (ch === "#") {
                    ctx.fillStyle = SKIN;
                    ctx.fillRect(ox + x, oy + y, 1, 1);
                } else if (ch === "d") {
                    ctx.fillStyle = SKIN_DARK;
                    ctx.fillRect(ox + x, oy + y, 1, 1);
                }
                // '.' = transparent, skip
            }
        }
    }

    // -----------------------------------------------------------------------
    // DRAW: Bitmap font character at atlas position (ox, oy)
    //
    // Reads the 8-byte glyph from FONT_DATA and stamps each set bit as a
    // white pixel.  Characters without explicit data render as a small box
    // (the "missing glyph" placeholder).
    // -----------------------------------------------------------------------
    function drawFontChar(ctx, ox, oy, charCode) {
        const glyph = FONT_DATA[charCode];
        if (!glyph) {
            // Missing glyph: draw a small outlined box as a placeholder
            ctx.fillStyle = "#FFFFFF";
            for (let x = 1; x < 7; x++) {
                ctx.fillRect(ox + x, oy + 1, 1, 1); // top edge
                ctx.fillRect(ox + x, oy + 6, 1, 1); // bottom edge
            }
            for (let y = 1; y < 7; y++) {
                ctx.fillRect(ox + 1, oy + y, 1, 1); // left edge
                ctx.fillRect(ox + 6, oy + y, 1, 1); // right edge
            }
            return;
        }

        ctx.fillStyle = "#FFFFFF";
        for (let row = 0; row < 8; row++) {
            const byte = glyph[row];
            for (let bit = 0; bit < 8; bit++) {
                if (byte & (0x80 >> bit)) {
                    ctx.fillRect(ox + bit, oy + row, 1, 1);
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // MAIN: generateSpriteAtlas
    //
    // Draws every sprite onto an OffscreenCanvas, converts it to an
    // ImageBitmap, and returns it together with UV-lookup helpers.
    // -----------------------------------------------------------------------
    async function generateSpriteAtlas() {
        const canvas = new OffscreenCanvas(SIZE, SIZE);
        const ctx = canvas.getContext("2d");

        // Clear to transparent black
        ctx.clearRect(0, 0, SIZE, SIZE);

        // Disable any smoothing -- we want crisp pixel-art edges
        ctx.imageSmoothingEnabled = false;

        // ----- Row 0: Ball sprites (y = 0..15) ----------------------------
        for (let i = 0; i < BALL_COLORS.length; i++) {
            drawBall(ctx, i * CELL, 0, BALL_COLORS[i]);
        }

        // ----- Row 1: Ball glow sprites (y = 16..31) ----------------------
        for (let i = 0; i < BALL_COLORS.length; i++) {
            drawBallGlow(ctx, i * CELL, CELL, BALL_COLORS[i]);
        }

        // ----- Row 2: Hand sprites (y = 32..47) ---------------------------
        // Slot 0: left hand open
        drawHandSprite(ctx, 0 * CELL, 2 * CELL, LEFT_HAND_OPEN);
        // Slot 1: left hand closed
        drawHandSprite(ctx, 1 * CELL, 2 * CELL, LEFT_HAND_CLOSED);
        // Slot 2: right hand open (mirrored left open)
        drawHandSprite(ctx, 2 * CELL, 2 * CELL, mirrorPattern(LEFT_HAND_OPEN));
        // Slot 3: right hand closed (mirrored left closed)
        drawHandSprite(ctx, 3 * CELL, 2 * CELL, mirrorPattern(LEFT_HAND_CLOSED));

        // ----- Rows 4-9: Bitmap font (y = 64..159) ------------------------
        // 96 printable ASCII characters, 16 per row, each 8x8 pixels.
        // Characters are placed at 8px intervals horizontally within the 16px
        // atlas rows.  Row 4 starts at y = 64 (= FONT_START_ROW * CELL).
        for (let code = 32; code <= 126; code++) {
            const index = code - 32;            // 0-based index in the range
            const col = index % FONT_COLS;      // column within the font grid
            const row = Math.floor(index / FONT_COLS); // row within the font grid
            const px = col * FONT_W;            // pixel x in atlas
            const py = FONT_START_ROW * CELL + row * FONT_H; // pixel y in atlas
            drawFontChar(ctx, px, py, code);
        }

        // Convert to ImageBitmap for efficient use in WebGL / drawImage
        const imageBitmap = await createImageBitmap(canvas);

        // ----- Return atlas + UV helpers -----------------------------------
        return {
            imageBitmap: imageBitmap,

            /**
             * Get normalised UV rectangle for a ball sprite.
             * @param {number} colorIndex  0-7 (see BALL_COLORS order)
             * @returns {{u: number, v: number, w: number, h: number}}
             */
            getBallUV: function (colorIndex) {
                const ci = Math.max(0, Math.min(7, colorIndex | 0));
                return {
                    u: (ci * CELL) / SIZE,
                    v: 0 / SIZE,
                    w: CELL / SIZE,
                    h: CELL / SIZE,
                };
            },

            /**
             * Get normalised UV rectangle for a ball glow sprite.
             * @param {number} colorIndex  0-7
             * @returns {{u: number, v: number, w: number, h: number}}
             */
            getBallGlowUV: function (colorIndex) {
                const ci = Math.max(0, Math.min(7, colorIndex | 0));
                return {
                    u: (ci * CELL) / SIZE,
                    v: CELL / SIZE,
                    w: CELL / SIZE,
                    h: CELL / SIZE,
                };
            },

            /**
             * Get normalised UV rectangle for a hand sprite.
             * @param {boolean} isLeft   true = left hand, false = right hand
             * @param {boolean} isClosed true = closed/catching, false = open
             * @returns {{u: number, v: number, w: number, h: number}}
             */
            getHandUV: function (isLeft, isClosed) {
                // Slot order: 0=left-open, 1=left-closed, 2=right-open, 3=right-closed
                let slot;
                if (isLeft) {
                    slot = isClosed ? 1 : 0;
                } else {
                    slot = isClosed ? 3 : 2;
                }
                return {
                    u: (slot * CELL) / SIZE,
                    v: (2 * CELL) / SIZE,
                    w: CELL / SIZE,
                    h: CELL / SIZE,
                };
            },

            /**
             * Get normalised UV rectangle for a bitmap font character.
             * @param {number} charCode  ASCII code 32-126
             * @returns {{u: number, v: number, w: number, h: number}}
             */
            getCharUV: function (charCode) {
                const code = Math.max(32, Math.min(126, charCode | 0));
                const index = code - 32;
                const col = index % FONT_COLS;
                const row = Math.floor(index / FONT_COLS);
                return {
                    u: (col * FONT_W) / SIZE,
                    v: (FONT_START_ROW * CELL + row * FONT_H) / SIZE,
                    w: FONT_W / SIZE,
                    h: FONT_H / SIZE,
                };
            },

            /** Atlas texture size in pixels (always 256). */
            ATLAS_SIZE: SIZE,
        };
    }

    // Expose on the global object so it can be loaded via a <script> tag
    if (typeof window !== "undefined") {
        window.generateSpriteAtlas = generateSpriteAtlas;
    } else if (typeof globalThis !== "undefined") {
        globalThis.generateSpriteAtlas = generateSpriteAtlas;
    }
})();
