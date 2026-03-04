(async function() {
    'use strict';

    // ─── State ───
    const state = {
        panel: 'JUGGLE',        // JUGGLE | MATH | PATTERNS | HELP
        panels: ['JUGGLE', 'MATH', 'PATTERNS', 'HELP'],
        paused: false,
        speed: 1.0,
        patternLibrary: [],
        currentPatternIndex: 0,
        selectedPatternIndex: 0, // cursor in PATTERNS panel
        mathDetails: null,
        wasmReady: false,
        gpuReady: false,
        lastTime: 0,
    };

    const canvas = document.getElementById('canvas');
    const helpOverlay = document.getElementById('help-overlay');
    const statusLeft = document.getElementById('status-left');
    const statusRight = document.getElementById('status-right');

    // ─── Resize canvas to device pixels ───
    function resizeCanvas() {
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.floor(window.innerWidth * dpr);
        canvas.height = Math.floor(window.innerHeight * dpr);
    }
    resizeCanvas();
    window.addEventListener('resize', () => {
        resizeCanvas();
        if (renderer) renderer.resize();
    });

    // ─── Initialize Renderer ───
    let renderer = null;
    try {
        if (!navigator.gpu) throw new Error('WebGPU not supported');
        const spriteAtlas = await generateSpriteAtlas();
        renderer = new JuggleRenderer(canvas);
        await renderer.init(spriteAtlas);
        state.gpuReady = true;
        statusRight.textContent = 'GPU OK. Loading WASM...';
    } catch(e) {
        statusRight.textContent = 'GPU Error: ' + e.message;
        console.error('Renderer init failed:', e);
        return;
    }

    // ─── Load WASM ───
    try {
        const go = new Go();
        const result = await WebAssembly.instantiateStreaming(
            fetch('main.wasm'), go.importObject
        );
        go.run(result.instance); // don't await - it blocks forever (select{})

        // Wait a tick for Go to register functions
        await new Promise(r => setTimeout(r, 50));

        // Initialize the engine
        initEngine();

        // Load pattern library
        state.patternLibrary = JSON.parse(getPatternLibrary());

        // Get initial math details
        state.mathDetails = JSON.parse(getMathDetails());

        state.wasmReady = true;
        statusRight.textContent = 'Ready. Press ? for help.';
    } catch(e) {
        statusRight.textContent = 'WASM Error: ' + e.message;
        console.error('WASM init failed:', e);
        return;
    }

    // ─── Keyboard Handler ───
    document.addEventListener('keydown', (e) => {
        if (!state.wasmReady) return;

        switch(e.key) {
            case 'Tab':
                e.preventDefault();
                const idx = state.panels.indexOf(state.panel);
                state.panel = state.panels[(idx + 1) % state.panels.length];
                break;

            case ' ':
                e.preventDefault();
                state.paused = !state.paused;
                setPaused(state.paused);
                break;

            case 'ArrowUp':
                e.preventDefault();
                if (state.panel === 'PATTERNS') {
                    state.selectedPatternIndex = Math.max(0, state.selectedPatternIndex - 1);
                }
                break;

            case 'ArrowDown':
                e.preventDefault();
                if (state.panel === 'PATTERNS') {
                    state.selectedPatternIndex = Math.min(
                        state.patternLibrary.length - 1,
                        state.selectedPatternIndex + 1
                    );
                }
                break;

            case 'ArrowLeft':
            case '-':
                e.preventDefault();
                state.speed = Math.max(0.1, Math.round((state.speed - 0.1) * 10) / 10);
                setSpeed(state.speed);
                break;

            case 'ArrowRight':
            case '+':
            case '=':
                e.preventDefault();
                state.speed = Math.min(3.0, Math.round((state.speed + 0.1) * 10) / 10);
                setSpeed(state.speed);
                break;

            case 'Enter':
                e.preventDefault();
                if (state.panel === 'PATTERNS') {
                    selectPattern(state.selectedPatternIndex);
                }
                break;

            case 'Delete':
            case 'Backspace':
                e.preventDefault();
                selectPattern(0); // Reset to "3"
                state.speed = 1.0;
                setSpeed(1.0);
                break;

            case '?':
                e.preventDefault();
                helpOverlay.classList.toggle('hidden');
                break;

            case 'Escape':
                e.preventDefault();
                helpOverlay.classList.add('hidden');
                break;

            default:
                // Number keys 1-9 for quick pattern select
                const num = parseInt(e.key);
                if (num >= 1 && num <= 9 && num <= state.patternLibrary.length) {
                    e.preventDefault();
                    selectPattern(num - 1);
                }
                break;
        }
    });

    function selectPattern(index) {
        if (index < 0 || index >= state.patternLibrary.length) return;
        const pattern = state.patternLibrary[index];
        const result = JSON.parse(setPattern(pattern.notation));
        if (result.success) {
            state.currentPatternIndex = index;
            state.selectedPatternIndex = index;
            state.mathDetails = JSON.parse(getMathDetails());
        } else {
            console.error('Failed to set pattern:', result.error);
        }
    }

    // ─── Build text lines for current panel ───
    function buildTextLines(frameData) {
        const lines = [];
        const pat = state.patternLibrary[state.currentPatternIndex];

        // Header line always shown
        lines.push(`[${state.panel}] ${pat ? pat.name : frameData.pattern} (${frameData.pattern})`);
        lines.push('');

        switch (state.panel) {
            case 'JUGGLE':
                lines.push(`Objects: ${frameData.numObjects}  Beat: ${frameData.beat}  Speed: ${state.speed.toFixed(1)}x`);
                lines.push(`State: ${frameData.state}`);
                if (state.paused) lines.push('** PAUSED **');
                break;

            case 'MATH':
                if (state.mathDetails) {
                    const m = state.mathDetails;
                    lines.push(`Pattern: ${m.notation}  Period: ${m.period}  Objects: ${m.numObjects}`);
                    lines.push('');
                    lines.push(`Average Theorem: ${m.averageTheorem}`);
                    lines.push('');
                    lines.push('Permutation Test:');
                    if (m.permutationTest) {
                        m.permutationTest.forEach(s => lines.push(`  ${s}`));
                    }
                    lines.push('');
                    lines.push(`Ground State: ${m.isGround ? 'Yes' : 'No (Excited)'}`);
                    lines.push('');
                    if (m.states && m.states.length > 0) {
                        lines.push('State Sequence:');
                        m.states.forEach((s, i) => {
                            if (i < 8) lines.push(`  ${s}`);
                        });
                        if (m.states.length > 8) lines.push(`  ... (${m.states.length} total)`);
                    }
                    lines.push('');
                    lines.push(`Shannon: ${m.shannonTheorem}`);
                }
                break;

            case 'PATTERNS':
                state.patternLibrary.forEach((p, i) => {
                    const cursor = i === state.selectedPatternIndex ? '>' : ' ';
                    const current = i === state.currentPatternIndex ? '*' : ' ';
                    const stars = '*'.repeat(p.difficulty);
                    lines.push(`${cursor}${current} ${p.notation.padEnd(6)} ${p.name.padEnd(20)} ${stars}`);
                });
                lines.push('');
                lines.push('Enter to select | Arrows to navigate');
                break;

            case 'HELP':
                lines.push('Tab ........... Cycle panels');
                lines.push('Space ......... Play/Pause');
                lines.push('Up/Down ....... Navigate patterns');
                lines.push('Left/Right .... Adjust speed');
                lines.push('Enter ......... Select pattern');
                lines.push('Delete ........ Reset');
                lines.push('? ............. Toggle help overlay');
                lines.push('Escape ........ Close help');
                lines.push('1-9 ........... Quick select pattern');
                break;
        }

        return lines;
    }

    // ─── Render Loop ───
    function loop(timestamp) {
        requestAnimationFrame(loop);

        if (!state.wasmReady || !state.gpuReady) return;

        // Calculate delta time (cap at 100ms to prevent huge jumps)
        const dt = Math.min((timestamp - state.lastTime) / 1000, 0.1);
        state.lastTime = timestamp;

        // Tick the Go engine
        const frameJSON = tick(dt);
        if (!frameJSON) return;

        const frameData = JSON.parse(frameJSON);

        // Update status bar
        const pat = state.patternLibrary[state.currentPatternIndex];
        statusLeft.textContent = `JUGGLE MATH | ${state.panel}`;
        statusRight.textContent = `${pat ? pat.name : frameData.pattern} | Speed: ${state.speed.toFixed(1)}x | ${state.paused ? 'PAUSED' : 'PLAYING'}`;

        // Build text overlay
        const textLines = buildTextLines(frameData);

        // Render
        try {
            renderer.render(frameData, textLines);
        } catch(e) {
            console.error('Render error:', e);
        }
    }

    // Start the loop
    state.lastTime = performance.now();
    requestAnimationFrame(loop);

})();
