// main.go — WASM Entry Point and JavaScript Bridge for Juggle-Math
//
// This file is the WebAssembly entry point that bridges Go's juggling
// simulation engine to JavaScript running in the browser. It compiles
// with GOOS=js GOARCH=wasm and exposes a set of global functions that
// the front-end can call to drive the simulator.
//
// Architecture Overview (for learners):
//
//   Browser JS  <──js.FuncOf──>  main.go (this file)  ──>  Engine / Math / Patterns
//
//   1. JS calls a global function (e.g., window.setPattern("531"))
//   2. This file deserializes arguments, delegates to pure-Go logic
//   3. Results are JSON-serialized and returned as strings to JS
//
// Why JSON strings?  Go's syscall/js can only pass primitive types
// (numbers, strings, booleans) across the WASM boundary. Complex
// structs must be marshaled to JSON on the Go side and parsed with
// JSON.parse() on the JS side. This is the standard pattern for
// Go-WASM interop.
//
// Why `select {}` at the end of main()?  In a normal Go program,
// main() returning would terminate the process. In WASM, we need the
// Go runtime to stay alive so that our registered JS callbacks remain
// callable. The empty select blocks forever without consuming CPU.

package main

import (
	"encoding/json"
	"fmt"
	"syscall/js"
)

// engine is the singleton simulation engine shared across all JS calls.
// It is initialized by initEngine() and mutated by setPattern(), setSpeed(),
// setPaused(), and read by tick() and getMathDetails().
//
// Concurrency note: Browser JS is single-threaded, so we do not need
// a mutex here. Every js.FuncOf callback runs on the same goroutine
// that the JS event loop dispatches to.
var engine *Engine

// currentPattern tracks the pattern currently loaded in the engine.
// We keep a reference so that getMathDetails() can inspect it without
// needing the engine to expose its internal state.
var currentPattern *Pattern

// main registers all bridge functions on the global JS object and then
// blocks forever to keep the WASM instance alive.
//
// Registered functions:
//   - initEngine()           — initialize the engine with the default "3" cascade
//   - setPattern(notation)   — load a new siteswap pattern by notation string
//   - tick(dt)               — advance simulation by dt seconds, return frame JSON
//   - getPatternLibrary()    — return the full pattern library as JSON
//   - validatePattern(notation) — check if a notation is valid, return analysis JSON
//   - getMathDetails()       — return deep mathematical analysis of current pattern
//   - setSpeed(speed)        — set simulation playback speed multiplier
//   - setPaused(paused)      — pause or resume the simulation
func main() {
	// ---------------------------------------------------------------
	// 1. initEngine() -> nil
	//
	// Initializes the simulation engine with the first pattern in the
	// library, which by convention is the 3-ball cascade — the most
	// fundamental juggling pattern and the one every beginner learns.
	//
	// Call this once after the WASM module loads and before calling
	// tick() or any engine-dependent function.
	// ---------------------------------------------------------------
	js.Global().Set("initEngine", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("initEngine")

		library := GetPatternLibrary()
		if len(library) == 0 {
			js.Global().Get("console").Call("error", "initEngine: pattern library is empty")
			return nil
		}

		// Use the first pattern (the "3" cascade) as the default.
		p := library[0]
		currentPattern = &p
		engine = NewEngine(currentPattern)
		return nil
	}))

	// ---------------------------------------------------------------
	// 2. setPattern(notation string) -> JSON string
	//
	// Parses and validates a siteswap notation string, then loads it
	// into the engine. If the notation matches a known library pattern,
	// the library's human-friendly name and description are used.
	//
	// Returns JSON:
	//   { "success": true }
	//   { "success": false, "error": "description of what went wrong" }
	//
	// Example from JS:
	//   const result = JSON.parse(setPattern("531"));
	//   if (!result.success) alert(result.error);
	// ---------------------------------------------------------------
	js.Global().Set("setPattern", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("setPattern")

		if len(args) < 1 {
			return js.ValueOf(jsonError("setPattern requires 1 argument: notation string"))
		}
		notation := args[0].String()

		// Step 1: Parse the siteswap notation into integer throw values.
		// For example, "531" becomes []int{5, 3, 1}.
		throws, err := ParseSiteswap(notation)
		if err != nil {
			return js.ValueOf(jsonError(fmt.Sprintf("parse error: %v", err)))
		}

		// Step 2: Validate the throw sequence using the siteswap
		// average test — the sum of throws must be divisible by the
		// period (number of beats). This is because each throw value
		// represents how many beats until the object lands, and the
		// landing slots must not collide.
		valid, reason := ValidateSiteswap(throws)
		if !valid {
			return js.ValueOf(jsonError(fmt.Sprintf("invalid pattern: %s", reason)))
		}

		// Step 3: Compute derived properties.
		numObjects := ComputeNumObjects(throws)
		states, _ := ComputeStates(throws)

		// Determine if this pattern returns to the ground state.
		// The ground state is the "home" state where all objects are
		// in the lowest possible positions — it represents the most
		// stable configuration of the juggling pattern.
		isGround := false
		if len(states) > 0 {
			isGround = IsGroundState(states[0])
		}

		// Step 4: Build the Pattern struct.
		pattern := Pattern{
			Notation:   notation,
			Throws:     throws,
			NumObjects: numObjects,
			Period:     len(throws),
			IsValid:    true,
			IsGround:   isGround,
		}

		// Step 5: Check if this notation matches a known library pattern.
		// If so, inherit the curated name, description, and difficulty
		// rating so the UI can display richer information.
		library := GetPatternLibrary()
		for _, lp := range library {
			if lp.Notation == notation {
				pattern.Name = lp.Name
				pattern.Description = lp.Description
				pattern.Difficulty = lp.Difficulty
				break
			}
		}

		// If no library match, give it a generic name.
		if pattern.Name == "" {
			pattern.Name = fmt.Sprintf("Pattern %s", notation)
			pattern.Description = fmt.Sprintf("Custom siteswap pattern with %d objects", numObjects)
		}

		// Step 6: Load the pattern into the engine.
		currentPattern = &pattern
		engine.SetPattern(currentPattern)

		result, err := json.Marshal(map[string]interface{}{
			"success": true,
		})
		if err != nil {
			return js.ValueOf(jsonError(fmt.Sprintf("JSON marshal error: %v", err)))
		}
		return js.ValueOf(string(result))
	}))

	// ---------------------------------------------------------------
	// 3. tick(dt float64) -> JSON string of FrameData
	//
	// Advances the simulation by dt seconds and returns the resulting
	// frame data as JSON. The front-end should call this once per
	// requestAnimationFrame callback, typically passing the delta time
	// since the last frame (e.g., 0.016 for 60 FPS).
	//
	// The returned FrameData contains positions and states of all
	// objects and hands, which the renderer uses to draw the scene.
	//
	// Example from JS:
	//   function animate(timestamp) {
	//     const dt = (timestamp - lastTime) / 1000;
	//     const frame = JSON.parse(tick(dt));
	//     render(frame);
	//     requestAnimationFrame(animate);
	//   }
	// ---------------------------------------------------------------
	js.Global().Set("tick", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("tick")

		if engine == nil {
			return js.ValueOf(jsonError("engine not initialized — call initEngine() first"))
		}
		if len(args) < 1 {
			return js.ValueOf(jsonError("tick requires 1 argument: dt (float64 seconds)"))
		}

		dt := args[0].Float()
		frameData := engine.Tick(dt)

		result, err := json.Marshal(frameData)
		if err != nil {
			return js.ValueOf(jsonError(fmt.Sprintf("JSON marshal error: %v", err)))
		}
		return js.ValueOf(string(result))
	}))

	// ---------------------------------------------------------------
	// 4. getPatternLibrary() -> JSON string of []Pattern
	//
	// Returns the full library of curated siteswap patterns as a JSON
	// array. Each entry includes the notation, name, description,
	// difficulty rating, and mathematical properties.
	//
	// The library is hardcoded and serves as both a reference for
	// common patterns and a teaching tool — patterns are ordered by
	// difficulty so learners can progress naturally.
	//
	// Example from JS:
	//   const patterns = JSON.parse(getPatternLibrary());
	//   patterns.forEach(p => addToMenu(p.Name, p.Notation));
	// ---------------------------------------------------------------
	js.Global().Set("getPatternLibrary", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("getPatternLibrary")

		library := GetPatternLibrary()
		result, err := json.Marshal(library)
		if err != nil {
			return js.ValueOf(jsonError(fmt.Sprintf("JSON marshal error: %v", err)))
		}
		return js.ValueOf(string(result))
	}))

	// ---------------------------------------------------------------
	// 5. validatePattern(notation string) -> JSON string
	//
	// Validates a siteswap notation without loading it into the engine.
	// Useful for real-time input validation in the UI — call this as
	// the user types to give immediate feedback.
	//
	// Returns JSON:
	//   { "valid": true,  "numObjects": 3 }
	//   { "valid": false, "error": "why it's invalid", "numObjects": 0 }
	//
	// Example from JS:
	//   input.addEventListener('input', () => {
	//     const v = JSON.parse(validatePattern(input.value));
	//     indicator.className = v.valid ? 'ok' : 'error';
	//   });
	// ---------------------------------------------------------------
	js.Global().Set("validatePattern", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("validatePattern")

		if len(args) < 1 {
			return js.ValueOf(jsonError("validatePattern requires 1 argument: notation string"))
		}
		notation := args[0].String()

		// Parse the notation.
		throws, err := ParseSiteswap(notation)
		if err != nil {
			result, marshalErr := json.Marshal(map[string]interface{}{
				"valid":      false,
				"error":      fmt.Sprintf("parse error: %v", err),
				"numObjects": 0,
			})
			if marshalErr != nil {
				return js.ValueOf(jsonError(fmt.Sprintf("JSON marshal error: %v", marshalErr)))
			}
			return js.ValueOf(string(result))
		}

		// Validate the throw sequence.
		valid, reason := ValidateSiteswap(throws)
		if !valid {
			result, marshalErr := json.Marshal(map[string]interface{}{
				"valid":      false,
				"error":      reason,
				"numObjects": 0,
			})
			if marshalErr != nil {
				return js.ValueOf(jsonError(fmt.Sprintf("JSON marshal error: %v", marshalErr)))
			}
			return js.ValueOf(string(result))
		}

		numObjects := ComputeNumObjects(throws)
		result, marshalErr := json.Marshal(map[string]interface{}{
			"valid":      true,
			"numObjects": numObjects,
		})
		if marshalErr != nil {
			return js.ValueOf(jsonError(fmt.Sprintf("JSON marshal error: %v", marshalErr)))
		}
		return js.ValueOf(string(result))
	}))

	// ---------------------------------------------------------------
	// 6. getMathDetails() -> JSON string of MathInfo
	//
	// Returns a deep mathematical analysis of the currently loaded
	// pattern. This includes state diagrams, transition tables,
	// orbit decomposition, and other properties that help learners
	// understand the mathematical structure behind juggling.
	//
	// Siteswap math is surprisingly rich — it connects to permutation
	// groups, modular arithmetic, and finite automata theory.
	//
	// Example from JS:
	//   const math = JSON.parse(getMathDetails());
	//   renderStateGraph(math.states, math.transitions);
	// ---------------------------------------------------------------
	js.Global().Set("getMathDetails", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("getMathDetails")

		if currentPattern == nil {
			return js.ValueOf(jsonError("no pattern loaded — call initEngine() or setPattern() first"))
		}

		mathInfo := GetMathDetails(currentPattern.Throws, currentPattern.Notation)
		result, err := json.Marshal(mathInfo)
		if err != nil {
			return js.ValueOf(jsonError(fmt.Sprintf("JSON marshal error: %v", err)))
		}
		return js.ValueOf(string(result))
	}))

	// ---------------------------------------------------------------
	// 7. setSpeed(speed float64) -> nil
	//
	// Sets the simulation playback speed multiplier.
	//   - 1.0 = normal speed
	//   - 0.5 = half speed (slow motion, great for learning)
	//   - 2.0 = double speed
	//
	// This affects how fast the engine processes time in tick().
	// The actual dt passed to tick() is multiplied by this factor
	// inside the engine.
	// ---------------------------------------------------------------
	js.Global().Set("setSpeed", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("setSpeed")

		if engine == nil {
			js.Global().Get("console").Call("error", "setSpeed: engine not initialized")
			return nil
		}
		if len(args) < 1 {
			js.Global().Get("console").Call("error", "setSpeed requires 1 argument: speed (float64)")
			return nil
		}

		speed := args[0].Float()
		engine.SetSpeed(speed)
		return nil
	}))

	// ---------------------------------------------------------------
	// 8. setPaused(paused bool) -> nil
	//
	// Pauses or resumes the simulation. When paused, tick() still
	// returns frame data but the simulation time does not advance,
	// effectively freezing the objects in place.
	//
	// This is useful for:
	//   - Inspecting a specific moment in the pattern
	//   - Studying hand/object positions at a particular beat
	//   - UI pause buttons
	// ---------------------------------------------------------------
	js.Global().Set("setPaused", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		defer recoverPanic("setPaused")

		if engine == nil {
			js.Global().Get("console").Call("error", "setPaused: engine not initialized")
			return nil
		}
		if len(args) < 1 {
			js.Global().Get("console").Call("error", "setPaused requires 1 argument: paused (bool)")
			return nil
		}

		paused := args[0].Bool()
		engine.SetPaused(paused)
		return nil
	}))

	// Log readiness so the front-end knows the WASM module is fully
	// initialized and all functions are available on the global object.
	js.Global().Get("console").Call("log", "[juggle-math] WASM module loaded, functions registered")

	// Block forever. In Go-WASM, if main() returns, the runtime shuts
	// down and all registered js.FuncOf callbacks become invalid.
	// The empty select{} is idiomatic Go for "block forever without
	// busy-waiting" — it tells the scheduler there is nothing to do
	// but the goroutine should not exit.
	select {}
}

// jsonError is a helper that produces a JSON-encoded error response.
// Every bridge function that returns data uses this for consistency,
// so the JS side can always check for an "error" key.
//
// Pattern: all bridge functions return either valid data JSON or an
// error JSON of the form {"success": false, "error": "message"}.
// This avoids the JS side needing to handle exceptions — everything
// is a return value.
func jsonError(msg string) string {
	result, err := json.Marshal(map[string]interface{}{
		"success": false,
		"error":   msg,
	})
	if err != nil {
		// If we cannot even marshal an error message, return a
		// hardcoded fallback. This should never happen in practice.
		return `{"success":false,"error":"internal: failed to marshal error response"}`
	}
	return string(result)
}

// recoverPanic is a deferred helper that catches panics in bridge
// functions and logs them to the browser console instead of crashing
// the WASM instance.
//
// Why this matters: A panic in a js.FuncOf callback would terminate
// the entire Go WASM runtime, making all registered functions
// unusable. By recovering, we keep the runtime alive and give the
// developer a useful error message in the console.
//
// Usage:
//
//	js.FuncOf(func(this js.Value, args []js.Value) interface{} {
//	    defer recoverPanic("functionName")
//	    // ... function body ...
//	})
func recoverPanic(funcName string) {
	if r := recover(); r != nil {
		msg := fmt.Sprintf("[juggle-math] panic in %s: %v", funcName, r)
		js.Global().Get("console").Call("error", msg)
	}
}
