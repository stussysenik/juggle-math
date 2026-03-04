// =============================================================================
// renderer.js — WebGPU Rendering Engine for the Retro CRT Juggling Simulator
// =============================================================================
//
// This file implements a two-pass WebGPU rendering pipeline:
//
//   Pass 1 (Sprite Pass):
//     Renders instanced quads (balls, ball glow trails, hands, text characters)
//     from a sprite atlas onto an offscreen render target. Each sprite is a
//     SpriteInstance packed into a GPU storage buffer — no vertex buffers needed.
//     The vertex shader procedurally generates quad geometry from vertex_index
//     and instance_index alone (see shaders.wgsl for the full explanation).
//
//   Pass 2 (CRT Post-Processing Pass):
//     Reads the offscreen texture and applies a stack of retro CRT effects
//     (barrel distortion, chromatic aberration, scanlines, RGB sub-pixel mask,
//     vignette, phosphor glow, flicker) before presenting to the canvas.
//
// Architecture:
//   - Loaded as a regular <script> tag (not an ES module), so the class is
//     assigned to `window.JuggleRenderer`.
//   - The renderer is stateless with respect to simulation — it receives a
//     complete FrameData snapshot each frame and builds sprites from scratch.
//   - Max 512 sprite instances per frame. If the budget is exceeded, text
//     lines are truncated first (gameplay visuals are never dropped).
//
// Coordinate conventions:
//   - The simulation (Go WASM) uses normalized [0,1] coordinates where (0,0)
//     is top-left and (1,1) is bottom-right. The renderer passes these
//     directly to the GPU — the vertex shader converts to clip space.
//   - UV coordinates reference a 256x256 sprite atlas in standard [0,1] space.
//
// Dependencies:
//   - A spriteAtlas object with methods: getBallUV, getBallGlowUV, getHandUV,
//     getCharUV — each returning { u, v, w, h } in normalized atlas coords.
//   - shaders.wgsl must be fetchable from the same directory.
//   - A browser with WebGPU support (Chrome 113+, Edge 113+, Firefox Nightly).
// =============================================================================


// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Maximum number of sprite instances per frame. This caps the GPU storage
// buffer size and prevents runaway memory usage if the simulation produces
// unexpected data. 512 instances * 48 bytes = 24,576 bytes.
const MAX_INSTANCES = 512;

// Number of floats per sprite instance. Matches the SpriteInstance struct
// in shaders.wgsl: pos(2) + size(2) + uv_offset(2) + uv_size(2) + tint(4).
const FLOATS_PER_INSTANCE = 12;

// Byte size of the instance storage buffer.
const INSTANCE_BUFFER_SIZE = MAX_INSTANCES * FLOATS_PER_INSTANCE * 4; // 24576 bytes

// Byte size of the CRT uniform buffer. Matches CRTUniforms in shaders.wgsl:
// resolution(vec2f = 8 bytes) + time(f32 = 4 bytes) + padding(f32 = 4 bytes).
const CRT_UNIFORM_SIZE = 16;

// Dark blue-black background for the sprite pass — gives the CRT that deep,
// warm darkness you see on a powered-on tube with no signal.
const CLEAR_COLOR = { r: 0.02, g: 0.02, b: 0.05, a: 1.0 };

// CRT-green text color for the HUD overlay. This shade (#00FF88) matches the
// green phosphor look of early monochrome terminals (P1 phosphor).
const TEXT_TINT = { r: 0.0, g: 1.0, b: 0.533, a: 1.0 };

// Sprite sizing in normalized [0,1] coordinates. These values are tuned so
// that balls, hands, and text look proportionally correct on a typical canvas.
const BALL_SIZE = 0.04;
const HAND_SIZE = 0.05;
const CHAR_WIDTH = 0.012;
const CHAR_HEIGHT = 0.020;

// Text layout: where the HUD text starts and how much vertical space
// each line occupies, all in normalized coordinates.
const TEXT_START_X = 0.02;
const TEXT_START_Y = 0.02;
const TEXT_LINE_SPACING = 0.025;

// Trail glow: the minimum alpha for the oldest trail point.
// Alpha interpolates linearly from this value (oldest) to 0.6 (newest).
const TRAIL_MIN_ALPHA = 0.05;
const TRAIL_MAX_ALPHA = 0.6;

// Trail glow sprite size — slightly larger than the ball for a halo effect.
const TRAIL_SIZE = 0.03;


// ---------------------------------------------------------------------------
// JuggleRenderer class
// ---------------------------------------------------------------------------

window.JuggleRenderer = class JuggleRenderer {

    // -----------------------------------------------------------------------
    // Constructor
    // -----------------------------------------------------------------------

    /**
     * Creates a new renderer bound to the given canvas element.
     *
     * The renderer is not usable until init() completes — WebGPU setup is
     * asynchronous because requesting an adapter and device are async operations
     * (the browser may need to negotiate with the OS GPU driver).
     *
     * @param {HTMLCanvasElement} canvas — The canvas to render into.
     */
    constructor(canvas) {
        this.canvas = canvas;

        // GPU objects — populated by init().
        this.device = null;
        this.context = null;
        this.canvasFormat = null;

        // Shader module (shared between both pipelines).
        this.shaderModule = null;

        // Sprite atlas GPU texture and associated sampler.
        this.atlasTexture = null;
        this.nearestSampler = null;  // Pixelated look for sprites.
        this.linearSampler = null;   // Smooth sampling for CRT post-process.

        // Buffers.
        this.instanceBuffer = null;   // Storage buffer for sprite instances.
        this.crtUniformBuffer = null; // Uniform buffer for CRT pass.

        // Offscreen render target (intermediate between Pass 1 and Pass 2).
        this.offscreenTexture = null;

        // Render pipelines.
        this.spritePipeline = null;
        this.crtPipeline = null;

        // Bind groups (reference textures, so they must be recreated on resize).
        this.spriteBindGroup = null;
        this.crtBindGroup = null;

        // Sprite atlas reference (used for UV lookups during render).
        this.spriteAtlas = null;

        // CPU-side instance data array, reused each frame to avoid allocation.
        this.instanceData = new Float32Array(MAX_INSTANCES * FLOATS_PER_INSTANCE);

        // Track canvas dimensions to detect resize.
        this._lastWidth = 0;
        this._lastHeight = 0;
    }

    // -----------------------------------------------------------------------
    // init — Asynchronous GPU setup
    // -----------------------------------------------------------------------

    /**
     * Initializes the WebGPU rendering pipeline. Must be called once before
     * the first render() call.
     *
     * @param {Object} spriteAtlas — The sprite atlas object with UV lookup
     *        methods and an `imageBitmap` property containing the atlas image.
     * @returns {Promise<boolean>} True if initialization succeeded, false if
     *          WebGPU is not available.
     */
    async init(spriteAtlas) {
        this.spriteAtlas = spriteAtlas;

        // -----------------------------------------------------------------
        // Step 1: Request WebGPU adapter and device
        // -----------------------------------------------------------------
        //
        // The adapter represents a physical GPU (or software fallback).
        // The device is our logical connection to it — all GPU objects
        // (buffers, textures, pipelines) are created through the device.

        if (!navigator.gpu) {
            console.error(
                '[JuggleRenderer] WebGPU is not supported in this browser. ' +
                'Try Chrome 113+, Edge 113+, or Firefox Nightly with ' +
                'dom.webgpu.enabled = true.'
            );
            return false;
        }

        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            console.error(
                '[JuggleRenderer] Failed to get WebGPU adapter. Your GPU ' +
                'may not support WebGPU, or it may be blocked by the browser.'
            );
            return false;
        }

        const device = await adapter.requestDevice();
        this.device = device;

        // Handle device loss gracefully. This can happen if the GPU driver
        // crashes or the device is physically removed (external GPU).
        device.lost.then((info) => {
            console.error('[JuggleRenderer] WebGPU device lost:', info.message);
            if (info.reason !== 'destroyed') {
                // Attempt re-initialization. The caller should catch errors.
                console.warn('[JuggleRenderer] Attempting to re-initialize...');
            }
        });

        // -----------------------------------------------------------------
        // Step 2: Configure the canvas context
        // -----------------------------------------------------------------
        //
        // getPreferredCanvasFormat() returns the optimal texture format for
        // the current display — typically 'bgra8unorm' on most platforms.
        // Using the preferred format avoids an extra format conversion blit.

        this.context = this.canvas.getContext('webgpu');
        this.canvasFormat = navigator.gpu.getPreferredCanvasFormat();

        this.context.configure({
            device: device,
            format: this.canvasFormat,
            // Premultiplied alpha lets us composite the canvas over HTML
            // content with correct blending (e.g., if the canvas is layered
            // over other UI elements).
            alphaMode: 'premultiplied',
        });

        // -----------------------------------------------------------------
        // Step 3: Load and compile WGSL shaders
        // -----------------------------------------------------------------

        const shaderCode = await this._fetchShaders();
        this.shaderModule = device.createShaderModule({
            label: 'Juggle shaders',
            code: shaderCode,
        });

        // -----------------------------------------------------------------
        // Step 4: Upload the sprite atlas texture
        // -----------------------------------------------------------------
        //
        // The atlas is a 256x256 RGBA image containing all sprite art: balls
        // in 8 colors, ball glow variants, hand poses, and a bitmap font.
        // We upload it once and reference it every frame via a texture binding.

        this.atlasTexture = device.createTexture({
            label: 'Sprite atlas',
            size: [256, 256],
            format: 'rgba8unorm',
            usage:
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.COPY_DST |
                GPUTextureUsage.RENDER_ATTACHMENT,
        });

        device.queue.copyExternalImageToTexture(
            { source: spriteAtlas.imageBitmap },
            { texture: this.atlasTexture },
            [256, 256]
        );

        // -----------------------------------------------------------------
        // Step 5: Create samplers
        // -----------------------------------------------------------------
        //
        // Two samplers for two different aesthetics:
        //   - Nearest-neighbor for sprites: preserves the pixel-art look of
        //     the atlas. Bilinear filtering would blur the edges and destroy
        //     the retro crispness.
        //   - Linear for the CRT pass: smooths the offscreen texture when
        //     sampled at slightly offset UVs (chromatic aberration, glow).

        this.nearestSampler = device.createSampler({
            label: 'Nearest sampler (sprites)',
            magFilter: 'nearest',
            minFilter: 'nearest',
            addressModeU: 'clamp-to-edge',
            addressModeV: 'clamp-to-edge',
        });

        this.linearSampler = device.createSampler({
            label: 'Linear sampler (CRT)',
            magFilter: 'linear',
            minFilter: 'linear',
            addressModeU: 'clamp-to-edge',
            addressModeV: 'clamp-to-edge',
        });

        // -----------------------------------------------------------------
        // Step 6: Create buffers
        // -----------------------------------------------------------------

        // Instance storage buffer: holds up to 512 sprite instances.
        // Usage STORAGE means the shader reads it as `var<storage, read>`.
        // Usage COPY_DST means we can write to it from the CPU via
        // device.queue.writeBuffer() each frame.
        this.instanceBuffer = device.createBuffer({
            label: 'Sprite instance buffer',
            size: INSTANCE_BUFFER_SIZE,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });

        // CRT uniform buffer: 16 bytes for resolution, time, and padding.
        this.crtUniformBuffer = device.createBuffer({
            label: 'CRT uniform buffer',
            size: CRT_UNIFORM_SIZE,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        // -----------------------------------------------------------------
        // Step 7: Create the offscreen render target
        // -----------------------------------------------------------------

        this._createOffscreenTexture();

        // -----------------------------------------------------------------
        // Step 8: Create render pipelines
        // -----------------------------------------------------------------

        this._createPipelines();

        // -----------------------------------------------------------------
        // Step 9: Create bind groups
        // -----------------------------------------------------------------

        this._createBindGroups();

        // Store initial dimensions for resize detection.
        this._lastWidth = this.canvas.width;
        this._lastHeight = this.canvas.height;

        console.log(
            '[JuggleRenderer] Initialized — ' +
            `canvas ${this.canvas.width}x${this.canvas.height}, ` +
            `format ${this.canvasFormat}, ` +
            `max ${MAX_INSTANCES} instances`
        );

        return true;
    }

    // -----------------------------------------------------------------------
    // render — Main per-frame entry point
    // -----------------------------------------------------------------------

    /**
     * Renders a single frame of the juggling simulation.
     *
     * This method is designed to be called once per requestAnimationFrame
     * callback. It builds sprite instances from the simulation's frame data,
     * uploads them to the GPU, and executes the two-pass rendering pipeline.
     *
     * @param {Object} frameData — The JSON-parsed output of the Go WASM
     *        tick() function. Contains balls, hands, timing, and state info.
     *        See physics.go FrameData struct for the full schema.
     * @param {string[]} textLines — Array of text strings to render as a
     *        CRT-green HUD overlay (pattern name, beat count, status, etc.).
     */
    render(frameData, textLines) {
        if (!this.device || !this.context) {
            return; // Not initialized or device was lost.
        }

        // Detect canvas resize and recreate size-dependent GPU resources.
        if (this.canvas.width !== this._lastWidth || this.canvas.height !== this._lastHeight) {
            this.resize();
        }

        // -----------------------------------------------------------------
        // Build sprite instances
        // -----------------------------------------------------------------
        //
        // We walk through the frame data and pack each visible element into
        // the instanceData Float32Array. The order matters for layering:
        //   1. Ball trails (behind everything — rendered first, drawn under)
        //   2. Balls (the main visual focus)
        //   3. Hands (slightly larger, partially occlude balls when catching)
        //   4. Text (always on top as an overlay)
        //
        // WebGPU draws instances in order, and with alpha blending enabled,
        // later instances draw on top of earlier ones.

        let instanceCount = 0;
        const data = this.instanceData;

        // Helper to write one instance into the Float32Array.
        // Returns true if the instance was added, false if the buffer is full.
        const addInstance = (posX, posY, sizeX, sizeY, uvX, uvY, uvW, uvH, tintR, tintG, tintB, tintA) => {
            if (instanceCount >= MAX_INSTANCES) {
                return false;
            }
            const offset = instanceCount * FLOATS_PER_INSTANCE;
            data[offset + 0] = posX;
            data[offset + 1] = posY;
            data[offset + 2] = sizeX;
            data[offset + 3] = sizeY;
            data[offset + 4] = uvX;
            data[offset + 5] = uvY;
            data[offset + 6] = uvW;
            data[offset + 7] = uvH;
            data[offset + 8] = tintR;
            data[offset + 9] = tintG;
            data[offset + 10] = tintB;
            data[offset + 11] = tintA;
            instanceCount++;
            return true;
        };

        // --- 1. Ball trails (glow sprites with decreasing alpha) ---
        //
        // Each ball has a trail array of recent positions (up to 20 entries,
        // oldest first). We render each trail point as a semi-transparent
        // glow sprite. The alpha fades linearly from TRAIL_MAX_ALPHA (newest)
        // to TRAIL_MIN_ALPHA (oldest), creating a comet-tail effect.

        if (frameData.balls) {
            for (let bi = 0; bi < frameData.balls.length; bi++) {
                const ball = frameData.balls[bi];
                if (!ball.trail || ball.trail.length === 0) {
                    continue;
                }

                const glowUV = this.spriteAtlas.getBallGlowUV(ball.color);
                const trailLen = ball.trail.length;

                for (let ti = 0; ti < trailLen; ti++) {
                    // Alpha interpolation: oldest trail point (index 0) gets
                    // the lowest alpha; newest (index trailLen-1) gets the highest.
                    const progress = trailLen > 1 ? ti / (trailLen - 1) : 1.0;
                    const alpha = TRAIL_MIN_ALPHA + (TRAIL_MAX_ALPHA - TRAIL_MIN_ALPHA) * progress;

                    const tp = ball.trail[ti];
                    // Center the glow sprite on the trail position.
                    const px = tp.x - TRAIL_SIZE * 0.5;
                    const py = tp.y - TRAIL_SIZE * 0.5;

                    if (!addInstance(
                        px, py, TRAIL_SIZE, TRAIL_SIZE,
                        glowUV.u, glowUV.v, glowUV.w, glowUV.h,
                        1.0, 1.0, 1.0, alpha
                    )) {
                        break; // Instance budget exhausted.
                    }
                }
            }
        }

        // --- 2. Balls ---
        //
        // Each ball is rendered as a sprite at its current position.
        // The tint is white (1,1,1,1) so the atlas colors show through
        // unmodified — ball coloring is baked into the atlas art.

        if (frameData.balls) {
            for (let bi = 0; bi < frameData.balls.length; bi++) {
                const ball = frameData.balls[bi];
                const uv = this.spriteAtlas.getBallUV(ball.color);

                // Center the ball sprite on the ball's position.
                const px = ball.position.x - BALL_SIZE * 0.5;
                const py = ball.position.y - BALL_SIZE * 0.5;

                addInstance(
                    px, py, BALL_SIZE, BALL_SIZE,
                    uv.u, uv.v, uv.w, uv.h,
                    1.0, 1.0, 1.0, 1.0
                );
            }
        }

        // --- 3. Hands ---
        //
        // Two hands, each with left/right and open/catching variants.
        // The atlas stores different frames for each combination.

        if (frameData.hands) {
            for (let hi = 0; hi < frameData.hands.length; hi++) {
                const hand = frameData.hands[hi];
                const uv = this.spriteAtlas.getHandUV(hand.isLeft, hand.catching);

                // Center the hand sprite on the hand's position.
                const px = hand.position.x - HAND_SIZE * 0.5;
                const py = hand.position.y - HAND_SIZE * 0.5;

                addInstance(
                    px, py, HAND_SIZE, HAND_SIZE,
                    uv.u, uv.v, uv.w, uv.h,
                    1.0, 1.0, 1.0, 1.0
                );
            }
        }

        // --- 4. Text overlay ---
        //
        // Each character is a small sprite from the bitmap font region of
        // the atlas. Characters are laid out left-to-right with fixed
        // spacing, and lines stack top-to-bottom.
        //
        // If the instance budget is running low, we truncate text lines
        // first — gameplay visuals (balls, hands, trails) take priority.

        if (textLines) {
            for (let li = 0; li < textLines.length; li++) {
                const line = textLines[li];
                const lineY = TEXT_START_Y + li * TEXT_LINE_SPACING;

                for (let ci = 0; ci < line.length; ci++) {
                    // Check remaining budget before each character.
                    if (instanceCount >= MAX_INSTANCES) {
                        break;
                    }

                    const charCode = line.charCodeAt(ci);

                    // Skip spaces — they are just empty gaps in the layout.
                    // Rendering a transparent sprite wastes an instance slot.
                    if (charCode === 32) {
                        continue;
                    }

                    const uv = this.spriteAtlas.getCharUV(charCode);
                    const charX = TEXT_START_X + ci * CHAR_WIDTH;

                    addInstance(
                        charX, lineY, CHAR_WIDTH, CHAR_HEIGHT,
                        uv.u, uv.v, uv.w, uv.h,
                        TEXT_TINT.r, TEXT_TINT.g, TEXT_TINT.b, TEXT_TINT.a
                    );
                }
            }
        }

        // -----------------------------------------------------------------
        // Upload instance data to the GPU
        // -----------------------------------------------------------------
        //
        // We only upload the bytes that are actually used (not the full 24KB
        // buffer). This reduces PCIe/memory bus traffic, which matters on
        // integrated GPUs where CPU and GPU share bandwidth.

        if (instanceCount > 0) {
            const usedBytes = instanceCount * FLOATS_PER_INSTANCE * 4;
            this.device.queue.writeBuffer(
                this.instanceBuffer,
                0,
                data.buffer,
                0,
                usedBytes
            );
        }

        // -----------------------------------------------------------------
        // Update CRT uniforms
        // -----------------------------------------------------------------
        //
        // Resolution is needed for scanline frequency and sub-pixel mask.
        // Time drives the flicker animation. We pass canvas pixel dimensions
        // (not CSS dimensions) because the shader operates in pixel space.

        const time = frameData.time || 0;
        this.device.queue.writeBuffer(
            this.crtUniformBuffer,
            0,
            new Float32Array([
                this.canvas.width,
                this.canvas.height,
                time,
                0.0, // Padding to satisfy 16-byte uniform alignment.
            ])
        );

        // -----------------------------------------------------------------
        // Encode and submit render passes
        // -----------------------------------------------------------------

        const commandEncoder = this.device.createCommandEncoder({
            label: 'Frame command encoder',
        });

        // --- Pass 1: Sprites → offscreen texture ---
        //
        // Clear to a deep blue-black, then draw all sprite instances as
        // instanced quads. The vertex shader generates 6 vertices per
        // instance (2 triangles), so we draw 6 * instanceCount vertices.

        const pass1 = commandEncoder.beginRenderPass({
            label: 'Sprite pass',
            colorAttachments: [{
                view: this.offscreenTexture.createView(),
                clearValue: CLEAR_COLOR,
                loadOp: 'clear',
                storeOp: 'store',
            }],
        });

        if (instanceCount > 0) {
            pass1.setPipeline(this.spritePipeline);
            pass1.setBindGroup(0, this.spriteBindGroup);
            // 6 vertices per quad (2 triangles), instanceCount quads.
            pass1.draw(6, instanceCount);
        }

        pass1.end();

        // --- Pass 2: CRT post-process → canvas ---
        //
        // A single full-screen triangle (3 vertices, no vertex buffer)
        // reads the offscreen texture and applies all CRT effects.
        // The oversized triangle is clipped by the hardware to the viewport.

        let canvasTexture;
        try {
            canvasTexture = this.context.getCurrentTexture();
        } catch (e) {
            // getCurrentTexture() can throw if the canvas is zero-sized
            // (e.g., minimized window) or if the context is lost.
            console.warn('[JuggleRenderer] Could not get canvas texture:', e.message);
            return;
        }

        const pass2 = commandEncoder.beginRenderPass({
            label: 'CRT post-process pass',
            colorAttachments: [{
                view: canvasTexture.createView(),
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                loadOp: 'clear',
                storeOp: 'store',
            }],
        });

        pass2.setPipeline(this.crtPipeline);
        pass2.setBindGroup(0, this.crtBindGroup);
        pass2.draw(3); // Full-screen triangle: 3 vertices, 1 instance.
        pass2.end();

        // Submit the command buffer to the GPU for execution.
        this.device.queue.submit([commandEncoder.finish()]);
    }

    // -----------------------------------------------------------------------
    // resize — Handle canvas dimension changes
    // -----------------------------------------------------------------------

    /**
     * Recreates size-dependent GPU resources (offscreen texture and bind groups)
     * when the canvas dimensions change.
     *
     * The offscreen texture must match the canvas size exactly — if it is
     * smaller, the CRT pass would sample a scaled-down image; if larger, we
     * waste GPU memory. Bind groups reference the offscreen texture, so they
     * must also be recreated.
     *
     * Call this explicitly, or it will be called automatically at the start
     * of render() when a size change is detected.
     */
    resize() {
        if (!this.device) {
            return;
        }

        const width = this.canvas.width;
        const height = this.canvas.height;

        // Guard against zero-size canvases (minimized windows, hidden tabs).
        // WebGPU textures must have non-zero dimensions.
        if (width === 0 || height === 0) {
            return;
        }

        // Destroy the old offscreen texture to free GPU memory.
        if (this.offscreenTexture) {
            this.offscreenTexture.destroy();
            this.offscreenTexture = null;
        }

        // Recreate at the new size.
        this._createOffscreenTexture();

        // Bind groups hold references to the old texture view, so we must
        // recreate them to point at the new offscreen texture.
        this._createBindGroups();

        this._lastWidth = width;
        this._lastHeight = height;

        console.log(`[JuggleRenderer] Resized to ${width}x${height}`);
    }

    // -----------------------------------------------------------------------
    // destroy — Clean up GPU resources
    // -----------------------------------------------------------------------

    /**
     * Releases all GPU resources held by this renderer. Call this when the
     * renderer is no longer needed (e.g., navigating away from the page or
     * switching to a different rendering backend).
     *
     * After calling destroy(), the renderer cannot be used until init() is
     * called again.
     */
    destroy() {
        if (this.offscreenTexture) {
            this.offscreenTexture.destroy();
            this.offscreenTexture = null;
        }
        if (this.atlasTexture) {
            this.atlasTexture.destroy();
            this.atlasTexture = null;
        }
        if (this.instanceBuffer) {
            this.instanceBuffer.destroy();
            this.instanceBuffer = null;
        }
        if (this.crtUniformBuffer) {
            this.crtUniformBuffer.destroy();
            this.crtUniformBuffer = null;
        }
        if (this.device) {
            this.device.destroy();
            this.device = null;
        }

        this.context = null;
        this.shaderModule = null;
        this.spritePipeline = null;
        this.crtPipeline = null;
        this.spriteBindGroup = null;
        this.crtBindGroup = null;

        console.log('[JuggleRenderer] Destroyed');
    }

    // -----------------------------------------------------------------------
    // Private: Fetch shader source
    // -----------------------------------------------------------------------

    /**
     * Fetches the WGSL shader source from the server.
     *
     * The shaders are kept in a separate .wgsl file for several reasons:
     *   - Syntax highlighting in editors that understand WGSL
     *   - Easier iteration (edit shaders without touching JS)
     *   - Cleaner separation of concerns (pipeline setup vs. GPU programs)
     *
     * @returns {Promise<string>} The WGSL shader source code.
     * @throws {Error} If the fetch fails (network error, 404, etc.).
     */
    async _fetchShaders() {
        const response = await fetch('shaders.wgsl');
        if (!response.ok) {
            throw new Error(
                `[JuggleRenderer] Failed to fetch shaders.wgsl: ` +
                `${response.status} ${response.statusText}`
            );
        }
        return response.text();
    }

    // -----------------------------------------------------------------------
    // Private: Create offscreen render target
    // -----------------------------------------------------------------------

    /**
     * Creates the offscreen texture used as the intermediate render target
     * between Pass 1 (sprites) and Pass 2 (CRT post-processing).
     *
     * The texture uses rgba8unorm format (not the canvas's preferred format)
     * because the CRT shader reads it as a regular 2D texture — it does not
     * need to match the swap chain format.
     *
     * Usage flags:
     *   - RENDER_ATTACHMENT: Pass 1 writes to it as a color attachment.
     *   - TEXTURE_BINDING: Pass 2 reads from it as a sampled texture.
     */
    _createOffscreenTexture() {
        // Guard against zero-size — can happen during early initialization
        // if the canvas hasn't been laid out yet.
        const width = Math.max(1, this.canvas.width);
        const height = Math.max(1, this.canvas.height);

        this.offscreenTexture = this.device.createTexture({
            label: 'Offscreen render target',
            size: [width, height],
            format: 'rgba8unorm',
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
    }

    // -----------------------------------------------------------------------
    // Private: Create render pipelines
    // -----------------------------------------------------------------------

    /**
     * Creates both render pipelines (sprite and CRT).
     *
     * Using layout: 'auto' tells WebGPU to infer the bind group layout from
     * the shader source. This is convenient for simple pipelines — we don't
     * need to manually specify every binding. The trade-off is that bind
     * groups must be created with getBindGroupLayout() from the pipeline.
     */
    _createPipelines() {
        // --- Sprite pipeline ---
        //
        // Renders instanced quads to the offscreen texture (rgba8unorm).
        // Alpha blending is enabled so trails and overlapping sprites
        // composite correctly.

        this.spritePipeline = this.device.createRenderPipeline({
            label: 'Sprite pipeline',
            layout: 'auto',
            vertex: {
                module: this.shaderModule,
                entryPoint: 'vs_sprite',
                // No vertex buffers — the shader reads from the storage buffer
                // using instance_index and generates quad geometry procedurally.
            },
            fragment: {
                module: this.shaderModule,
                entryPoint: 'fs_sprite',
                targets: [{
                    format: 'rgba8unorm',
                    blend: {
                        // Standard alpha blending:
                        //   output.rgb = src.rgb * src.a + dst.rgb * (1 - src.a)
                        //   output.a   = src.a   * 1     + dst.a   * (1 - src.a)
                        //
                        // This gives correct layering for semi-transparent trail
                        // sprites drawn on top of the dark background.
                        color: {
                            srcFactor: 'src-alpha',
                            dstFactor: 'one-minus-src-alpha',
                            operation: 'add',
                        },
                        alpha: {
                            srcFactor: 'one',
                            dstFactor: 'one-minus-src-alpha',
                            operation: 'add',
                        },
                    },
                }],
            },
            primitive: {
                topology: 'triangle-list',
            },
        });

        // --- CRT pipeline ---
        //
        // Renders a full-screen triangle to the swap chain texture (canvas).
        // No blending needed — the CRT shader writes every pixel.

        this.crtPipeline = this.device.createRenderPipeline({
            label: 'CRT post-process pipeline',
            layout: 'auto',
            vertex: {
                module: this.shaderModule,
                entryPoint: 'vs_crt',
            },
            fragment: {
                module: this.shaderModule,
                entryPoint: 'fs_crt',
                targets: [{
                    format: this.canvasFormat,
                    // No blend state — every pixel is fully overwritten by the
                    // CRT shader. Omitting blend is a micro-optimization that
                    // tells the GPU it can skip the read-modify-write cycle.
                }],
            },
            primitive: {
                topology: 'triangle-list',
            },
        });
    }

    // -----------------------------------------------------------------------
    // Private: Create bind groups
    // -----------------------------------------------------------------------

    /**
     * Creates bind groups for both pipelines.
     *
     * Bind groups are the WebGPU mechanism for connecting GPU resources
     * (buffers, textures, samplers) to shader bindings. They must be
     * recreated whenever any referenced resource changes — in our case,
     * that means whenever the offscreen texture is recreated on resize.
     *
     * Sprite bind group (matches shaders.wgsl group(0) for Pass 1):
     *   binding 0: instance storage buffer (SpriteInstance array)
     *   binding 1: atlas texture
     *   binding 2: nearest-neighbor sampler
     *
     * CRT bind group (matches shaders.wgsl group(0) for Pass 2):
     *   binding 0: offscreen texture (scene_texture)
     *   binding 1: linear sampler (scene_sampler)
     *   binding 2: CRT uniform buffer (resolution, time)
     */
    _createBindGroups() {
        // --- Sprite bind group ---
        this.spriteBindGroup = this.device.createBindGroup({
            label: 'Sprite bind group',
            layout: this.spritePipeline.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: { buffer: this.instanceBuffer },
                },
                {
                    binding: 1,
                    resource: this.atlasTexture.createView(),
                },
                {
                    binding: 2,
                    resource: this.nearestSampler,
                },
            ],
        });

        // --- CRT bind group ---
        this.crtBindGroup = this.device.createBindGroup({
            label: 'CRT bind group',
            layout: this.crtPipeline.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: this.offscreenTexture.createView(),
                },
                {
                    binding: 1,
                    resource: this.linearSampler,
                },
                {
                    binding: 2,
                    resource: { buffer: this.crtUniformBuffer },
                },
            ],
        });
    }
};
