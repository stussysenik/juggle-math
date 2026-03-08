# juggle-math

- note: an experiment of trying to spin up a WASM-enabled visual of someone juggling

Retro juggling simulator powered by Go/WASM and WebGPU. Visualizes siteswap patterns with real-time math breakdowns.

## Build & Run

Requires Go 1.22+ and a WebGPU-capable browser (Chrome 113+).

```bash
make serve
```

Opens at `http://localhost:8080`.

## Controls

| Key | Action |
|-----|--------|
| Tab | Cycle panels (Juggle / Math / Patterns / Help) |
| Space | Play / Pause |
| Up/Down | Navigate pattern list |
| Left/Right | Adjust speed |
| Enter | Select pattern |
| 1-9 | Quick select pattern |
| Delete | Reset to 3-ball cascade |
| ? | Toggle help overlay |
