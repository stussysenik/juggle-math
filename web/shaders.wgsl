// =============================================================================
// shaders.wgsl — Two-pass retro CRT juggling simulator shaders (WebGPU)
// =============================================================================
//
// Pass 1: Instanced sprite rendering (balls, text, hands) from a texture atlas
//         onto an offscreen render target.
//
// Pass 2: Full-screen CRT post-processing that reads the offscreen target and
//         applies barrel distortion, chromatic aberration, scanlines, RGB
//         sub-pixel mask, vignette, phosphor glow, and subtle flicker.
// =============================================================================


// ---------------------------------------------------------------------------
// PASS 1 — Sprite Rendering (instanced quads)
// ---------------------------------------------------------------------------
//
// Each visible element (juggling ball, hand, score text glyph, etc.) is a
// SpriteInstance.  The vertex shader procedurally generates a quad from 6
// vertices (2 triangles) per instance — no vertex buffer needed.  The fragment
// shader samples the shared texture atlas, applies a per-instance color tint,
// and performs a hard alpha test to discard transparent pixels.
// ---------------------------------------------------------------------------

/// Per-sprite data packed into a storage buffer.
/// The CPU side writes one of these for every on-screen element each frame.
struct SpriteInstance {
    // Position of the sprite's top-left corner in normalized (0–1) coords.
    pos: vec2f,
    // Width and height in normalized coords.
    size: vec2f,
    // Top-left UV coordinate in the texture atlas (0–1).
    uv_offset: vec2f,
    // Width and height of the sprite region in atlas UV space.
    uv_size: vec2f,
    // RGBA multiplicative tint — lets us recolor sprites on the fly
    // (e.g. flash red on wrong answer, green on correct).
    tint: vec4f,
};

// --- Bind group 0 for Pass 1 ------------------------------------------------
// binding 0: read-only storage buffer holding every SpriteInstance this frame
@group(0) @binding(0) var<storage, read> instances: array<SpriteInstance>;
// binding 1: the texture atlas containing all sprite art
@group(0) @binding(1) var atlas_texture: texture_2d<f32>;
// binding 2: sampler (typically linear + clamp-to-edge)
@group(0) @binding(2) var atlas_sampler: sampler;

/// Interpolated data passed from the sprite vertex shader to the fragment shader.
struct VSOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
    @location(1) tint: vec4f,
};

/// Sprite vertex shader.
///
/// Generates a quad (2 triangles, 6 vertices) per instance entirely from
/// built-in indices — no vertex buffer is bound.
///
/// Vertex winding (CCW front face):
///   Triangle 1: TL(0) → TR(1) → BL(2)
///   Triangle 2: BL(2) → TR(1) → BR(3)
///
/// Coordinate convention:
///   • Instance `pos` and `size` live in 0–1 normalised screen space where
///     (0,0) is top-left and (1,1) is bottom-right — the natural orientation
///     for 2-D UI / game layouts.
///   • The shader maps that to clip space (−1 … +1) and flips Y so that the
///     GPU's bottom-up convention matches our top-down coordinate system.
@vertex fn vs_sprite(
    @builtin(vertex_index) vertex_index: u32,
    @builtin(instance_index) instance_index: u32,
) -> VSOutput {
    // Map the 6 per-quad vertices to 4 unique corners.
    // 0=TL  1=TR  2=BL  3=BR
    let quad_index = array<u32, 6>(0u, 1u, 2u, 2u, 1u, 3u);
    let corner = quad_index[vertex_index];

    // Unit-square offsets for each corner.
    let corner_pos = array<vec2f, 4>(
        vec2f(0.0, 0.0), // TL
        vec2f(1.0, 0.0), // TR
        vec2f(0.0, 1.0), // BL
        vec2f(1.0, 1.0), // BR
    );

    let inst = instances[instance_index];
    let local = corner_pos[corner];

    // Position in 0–1 normalised screen space.
    let world = inst.pos + local * inst.size;

    // Convert to clip space:  x: 0→−1, 1→+1   y: 0→+1, 1→−1 (flip Y)
    let clip = vec2f(
        world.x * 2.0 - 1.0,
        -(world.y * 2.0 - 1.0),
    );

    // Compute atlas UV for this corner.
    let uv = inst.uv_offset + local * inst.uv_size;

    var out: VSOutput;
    out.position = vec4f(clip, 0.0, 1.0);
    out.uv = uv;
    out.tint = inst.tint;
    return out;
}

/// Sprite fragment shader.
///
/// Samples the texture atlas at the interpolated UV, multiplies by the
/// per-instance tint colour, and discards nearly-transparent fragments so
/// that overlapping sprites don't write bogus depth / blend incorrectly.
@fragment fn fs_sprite(in: VSOutput) -> @location(0) vec4f {
    let color = textureSample(atlas_texture, atlas_sampler, in.uv);

    // Multiplicative tint — use white (1,1,1,1) for no change.
    let tinted = vec4f(color.rgb * in.tint.rgb, color.a * in.tint.a);

    // Hard alpha test: anything below 10 % opacity is invisible.
    if (tinted.a < 0.1) {
        discard;
    }

    return tinted;
}


// ---------------------------------------------------------------------------
// PASS 2 — CRT Post-Processing (full-screen triangle)
// ---------------------------------------------------------------------------
//
// A single full-screen triangle (3 vertices, no vertex buffer) reads the
// offscreen render target produced by Pass 1 and applies a stack of retro CRT
// effects.  The effects are intentionally ordered so that each one feeds into
// the next in a visually coherent way:
//
//   1. Barrel distortion   — curved glass
//   2. Chromatic aberration — colour fringing near edges
//   3. Scanlines            — horizontal dark bands
//   4. RGB sub-pixel mask   — vertical phosphor stripes
//   5. Vignette             — darkened corners
//   6. Phosphor glow        — soft bloom from neighbouring pixels
//   7. Subtle flicker       — barely-perceptible brightness oscillation
// ---------------------------------------------------------------------------

/// Uniform block pushed once per frame by the CPU.
/// Fields are laid out for 16-byte (vec4) alignment as required by WebGPU
/// uniform buffer rules.
struct CRTUniforms {
    // Canvas dimensions in physical pixels — needed for scanline frequency
    // and sub-pixel mask calculations.
    resolution: vec2f,
    // Monotonically increasing time in seconds — drives animated effects
    // (flicker, potential future scroll-lines, etc.).
    time: f32,
    // Explicit padding to satisfy 16-byte struct alignment.
    _pad: f32,
};

// --- Bind group 0 for Pass 2 ------------------------------------------------
// binding 0: the offscreen colour attachment rendered in Pass 1
@group(0) @binding(0) var scene_texture: texture_2d<f32>;
// binding 1: sampler (linear + clamp-to-edge recommended)
@group(0) @binding(1) var scene_sampler: sampler;
// binding 2: per-frame uniforms (resolution, time)
@group(0) @binding(2) var<uniform> uniforms: CRTUniforms;

/// Interpolated data between the CRT vertex and fragment shaders.
struct CRTVSOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

/// CRT vertex shader — full-screen triangle.
///
/// Draws a single triangle that covers the entire viewport using only the
/// built-in vertex_index (0, 1, 2).  No vertex buffer is bound.
///
/// The oversized triangle is clipped by the hardware to the screen rect:
///
///       v2 (-1, 3)
///       |\
///       | \
///       |  \
///       |   \         (only the region inside the −1…+1 clip box is drawn)
///   ----+----\----
///   |   |     \  |
///   |   |      \ |
///   ----+-------\+
///    v0 (-1,-1)  v1 (3,-1)
///
/// UV coords map (0,0) to top-left and (1,1) to bottom-right of the scene
/// texture, matching the standard texture convention.
@vertex fn vs_crt(
    @builtin(vertex_index) vertex_index: u32,
) -> CRTVSOutput {
    // Three vertices of the oversized triangle.
    let positions = array<vec2f, 3>(
        vec2f(-1.0, -1.0), // bottom-left
        vec2f( 3.0, -1.0), // far right
        vec2f(-1.0,  3.0), // far top
    );

    // Matching UVs — note Y is flipped so (0,0) is top-left.
    let uvs = array<vec2f, 3>(
        vec2f(0.0, 1.0), // bottom-left  → uv (0, 1)
        vec2f(2.0, 1.0), // far right    → uv (2, 1)
        vec2f(0.0, -1.0), // far top      → uv (0,−1)
    );

    var out: CRTVSOutput;
    out.position = vec4f(positions[vertex_index], 0.0, 1.0);
    out.uv = uvs[vertex_index];
    return out;
}

/// CRT fragment shader — the heart of the retro look.
///
/// Each effect is applied sequentially; comments explain the "why" and the
/// maths so the shader doubles as an educational reference.
@fragment fn fs_crt(in: CRTVSOutput) -> @location(0) vec4f {

    // ---- Setup ----
    // `uv` starts in standard texture space: (0,0) top-left, (1,1) bottom-right.
    var uv = in.uv;

    // We'll accumulate the final pixel colour into `color`.
    // Start with a zero vector; we'll assign it after sampling.
    var color = vec3f(0.0, 0.0, 0.0);


    // =========================================================================
    // 1. BARREL DISTORTION — simulate the curved glass of a CRT monitor
    // =========================================================================
    //
    // Real CRT screens bulge outward.  We mimic this by remapping UVs so
    // that pixels near the edges are pushed further from the centre, making
    // straight lines bow outward.
    //
    // Math:  offset = uv * (1 + |uv|² * strength)
    //   - `centered` is the UV relative to the screen centre (−0.5 … +0.5).
    //   - `dot(centered, centered)` gives the squared distance from centre.
    //   - Multiplying by a small strength (0.04) keeps the warp subtle.

    let centered = uv - vec2f(0.5, 0.5);
    let dist_sq = dot(centered, centered);
    let barrel_strength = 0.04;
    uv = vec2f(0.5, 0.5) + centered * (1.0 + dist_sq * barrel_strength);

    // Pixels that warp outside the 0–1 range are beyond the CRT bezel —
    // paint them black and bail out early.
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
        return vec4f(0.0, 0.0, 0.0, 1.0);
    }


    // =========================================================================
    // 2. CHROMATIC ABERRATION — colour fringing from imperfect electron optics
    // =========================================================================
    //
    // In a real CRT the red, green, and blue electron beams don't converge
    // perfectly, especially near the screen edges.  We simulate this by
    // sampling each colour channel at a slightly different UV offset.
    //
    // The offset magnitude is proportional to distance from centre so the
    // effect is strongest at the corners and invisible in the middle — just
    // like a real tube.

    let ca_strength = 0.002;
    let ca_offset = centered * ca_strength; // direction = towards centre

    let r = textureSample(scene_texture, scene_sampler, uv + ca_offset).r;
    let g = textureSample(scene_texture, scene_sampler, uv).g;
    let b = textureSample(scene_texture, scene_sampler, uv - ca_offset).b;

    color = vec3f(r, g, b);


    // =========================================================================
    // 3. SCANLINES — the dark horizontal gaps between phosphor rows
    // =========================================================================
    //
    // CRT monitors draw the image one horizontal line at a time.  Between
    // each line there's a thin dark gap where no phosphors are excited.
    // We approximate this with a sinusoidal brightness modulation whose
    // frequency matches the pixel resolution of the canvas.
    //
    // `sin(y_pixels * pi)` oscillates once per pixel row.  The 0.9 + 0.1*
    // range keeps the darkest bands at 90 % brightness so the effect is
    // visible without crushing shadow detail.

    let scanline = 0.9 + 0.1 * sin(uv.y * uniforms.resolution.y * 3.14159);
    color = color * scanline;


    // =========================================================================
    // 4. RGB SUB-PIXEL MASK — vertical phosphor stripes
    // =========================================================================
    //
    // Each CRT pixel is made of three tiny phosphor stripes (Red, Green,
    // Blue) side by side.  When viewed up close you can see the individual
    // colours.  We simulate this by slightly boosting the channel that
    // corresponds to the current pixel column modulo 3, and dimming the
    // other two.
    //
    // The effect is kept very subtle (~5–10 %) to avoid colour shifts at
    // normal viewing distance while still giving a satisfying "zoomed-in CRT"
    // feel if the user looks closely.

    let pixel_x = u32(uv.x * uniforms.resolution.x) % 3u;
    var mask = vec3f(1.0, 1.0, 1.0);
    if (pixel_x == 0u) {
        // Red sub-pixel column: boost red, dim green and blue.
        mask = vec3f(1.1, 0.95, 0.95);
    } else if (pixel_x == 1u) {
        // Green sub-pixel column.
        mask = vec3f(0.95, 1.1, 0.95);
    } else {
        // Blue sub-pixel column.
        mask = vec3f(0.95, 0.95, 1.1);
    }
    color = color * mask;


    // =========================================================================
    // 5. VIGNETTE — darkened edges and corners
    // =========================================================================
    //
    // Real CRT screens are brighter in the centre and fall off toward the
    // edges due to the electron beam hitting the phosphors at an increasing
    // angle.  `smoothstep` gives us a nice S-curve falloff:
    //   - Fully bright inside a radius of 0.3 from centre.
    //   - Smoothly fades to dark by radius 0.8.
    //
    // `length(centered)` is the Euclidean distance from the UV centre (0.5,
    // 0.5).  The max possible distance is ~0.707 (corner of unit square), so
    // our thresholds cover the full range gracefully.

    let vignette = smoothstep(0.8, 0.3, length(centered));
    color = color * vignette;


    // =========================================================================
    // 6. PHOSPHOR GLOW — a cheap bloom / soft glow effect
    // =========================================================================
    //
    // Bright phosphors on a CRT bleed light into their neighbours, creating a
    // soft halo.  We approximate this with a simple 3×3 box blur of the scene
    // texture, then add a fraction of that blurred result back into the colour.
    //
    // This is intentionally lo-fi — a production bloom would use a multi-pass
    // Gaussian or Kawase blur, but for a retro aesthetic the slight softness
    // from a single-pass box kernel is charming and fast.

    let texel = vec2f(1.0, 1.0) / uniforms.resolution;
    var glow = vec3f(0.0, 0.0, 0.0);

    // 3×3 kernel: sample the 8 neighbours plus the centre pixel.
    // We loop manually because WGSL doesn't allow non-constant loop bounds
    // in all implementations, and unrolling 9 taps is trivial.
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f(-texel.x, -texel.y)).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f(     0.0, -texel.y)).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f( texel.x, -texel.y)).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f(-texel.x,      0.0)).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv                            ).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f( texel.x,      0.0)).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f(-texel.x,  texel.y)).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f(     0.0,  texel.y)).rgb;
    glow += textureSample(scene_texture, scene_sampler, uv + vec2f( texel.x,  texel.y)).rgb;

    // Average the 9 samples and mix a small portion (15 %) into the final
    // colour.  This softens bright edges without washing out the image.
    glow = glow / 9.0;
    let glow_intensity = 0.15;
    color = color + glow * glow_intensity;


    // =========================================================================
    // 7. SUBTLE FLICKER — simulating CRT power supply ripple
    // =========================================================================
    //
    // Old CRTs had a barely-perceptible brightness flicker caused by AC power
    // supply ripple and refresh rate interactions.  We replicate this with a
    // sinusoidal modulation of the final brightness.
    //
    // The range is 0.99–1.01 (±1 %) at 8 Hz — fast enough to feel "alive"
    // but slow enough not to cause discomfort.  The effect is deliberately
    // tiny; most players won't consciously notice it, but removing it would
    // make the image feel "too clean" for a retro aesthetic.

    let flicker = 0.99 + 0.01 * sin(uniforms.time * 8.0);
    color = color * flicker;


    // ---- Final output ----
    // Clamp to valid HDR-safe range (no negative values from the math above)
    // and emit with full opacity.
    return vec4f(clamp(color, vec3f(0.0), vec3f(1.0)), 1.0);
}
