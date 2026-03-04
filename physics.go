// physics.go — Physics simulation engine for the juggling simulator.
//
// This file implements the core simulation loop that drives the juggling
// animation. It models balls following siteswap patterns through parabolic
// arcs between two hands. All coordinates are normalized to [0, 1] so the
// renderer can scale to any canvas size.
//
// Architecture overview:
//   - Engine holds the full simulation state: balls, hands, timing, pattern.
//   - Tick(dt) advances the simulation by dt seconds and returns a FrameData
//     snapshot that the JS frontend can render directly (it serializes to JSON).
//   - Balls in flight follow parabolic trajectories computed from their throw
//     value (siteswap digit). Higher throw values produce higher, longer arcs.
//   - Hands perform subtle elliptical scooping motions each beat, mimicking
//     the circular hand paths real jugglers use.
//
// Siteswap refresher:
//   A siteswap is a sequence of integers where each digit tells you how many
//   beats into the future a ball will next be thrown. For example, the classic
//   3-ball cascade is "3" — each ball is thrown 3 beats ahead. Odd throw
//   values cross from one hand to the other; even values return to the same
//   hand. A throw of 0 means the hand is empty that beat.
package main

import (
	"math"
)

// ──────────────────────────────────────────────
// Public data types (JSON-serializable for JS)
// ──────────────────────────────────────────────

// Vec2 is a 2D vector in normalized [0,1] coordinate space.
// The origin (0,0) is the top-left corner of the canvas;
// x increases rightward, y increases downward.
type Vec2 struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// BallData is the per-frame snapshot of a single ball, sent to the renderer.
type BallData struct {
	ID       int    `json:"id"`
	Position Vec2   `json:"position"`
	Color    int    `json:"color"`  // color palette index 0-7
	InHand   bool   `json:"inHand"` // true when resting in a hand (not in flight)
	Trail    []Vec2 `json:"trail"`  // last 20 positions, for glow trail rendering
}

// HandData is the per-frame snapshot of one hand.
type HandData struct {
	Position Vec2 `json:"position"`
	IsLeft   bool `json:"isLeft"`
	Catching bool `json:"catching"` // true on the beat a ball arrives
}

// FrameData is the complete snapshot returned by Engine.Tick every frame.
// The JS frontend JSON-decodes this and draws everything.
type FrameData struct {
	Balls        []BallData `json:"balls"`
	Hands        []HandData `json:"hands"`
	Beat         int        `json:"beat"`
	BeatProgress float64    `json:"beatProgress"` // 0.0–1.0 within current beat
	State        string     `json:"state"`        // current siteswap state string
	Time         float64    `json:"time"`         // total elapsed seconds
	Pattern      string     `json:"pattern"`      // pattern string, e.g. "531"
	NumObjects   int        `json:"numObjects"`   // number of balls
	Paused       bool       `json:"paused"`
	Speed        float64    `json:"speed"` // current speed multiplier
}

// ──────────────────────────────────────────────
// Internal types
// ──────────────────────────────────────────────

// ball is the internal simulation state for a single ball.
// It tracks the current trajectory and timing so Tick can interpolate position.
type ball struct {
	id         int
	color      int  // palette index 0-7
	throwBeat  int  // the beat index when this ball was last thrown
	throwValue int  // siteswap digit for the current throw (determines arc height & duration)
	fromHand   int  // 0 = left, 1 = right — the hand that threw this ball
	startPos   Vec2 // position at moment of throw
	endPos     Vec2 // target landing position
	peakHeight float64
	inFlight   bool
	trail      []Vec2 // ring buffer of last 20 positions for glow trail
	heldByHand int    // which hand is holding this ball (-1 if in flight)
}

// ──────────────────────────────────────────────
// Constants
// ──────────────────────────────────────────────

const (
	// trailLength is how many past positions we store for glow trails.
	trailLength = 20

	// defaultBeatDuration is the base time in seconds for one beat.
	// At speed=1.0, one beat takes 0.4 seconds.
	defaultBeatDuration = 0.4

	// heightPerThrow controls how high a ball goes per unit of throw value.
	// A throw of 3 reaches 0.24 (normalized) above the throw point.
	heightPerThrow = 0.08

	// Hand base positions in normalized coordinates.
	// These are where the hands "rest" — the center of their scooping ellipse.
	leftHandBaseX  = 0.35
	leftHandBaseY  = 0.80
	rightHandBaseX = 0.65
	rightHandBaseY = 0.80

	// Scoop amplitude — how far hands move during their elliptical beat motion.
	scoopAmplitudeX = 0.02
	scoopAmplitudeY = 0.03

	// Speed clamp boundaries.
	minSpeed = 0.1
	maxSpeed = 3.0
)

// ──────────────────────────────────────────────
// Engine
// ──────────────────────────────────────────────

// Engine is the main simulation state machine. Create one with NewEngine,
// then call Tick(dt) each frame (typically at 60 fps, dt ≈ 0.016s).
//
// The engine is not safe for concurrent use — call it from a single goroutine
// or protect it with a mutex.
type Engine struct {
	pattern      *Pattern // the parsed siteswap pattern
	balls        []ball   // all balls in the simulation
	beat         int      // monotonically increasing beat counter
	beatTimer    float64  // seconds elapsed within the current beat (0 to beatDuration)
	beatDuration float64  // seconds per beat = defaultBeatDuration (unaffected by speed; speed scales dt instead)
	time         float64  // total elapsed simulation time in seconds
	speed        float64  // playback speed multiplier (0.1 – 3.0)
	paused       bool
	leftHand     Vec2 // current animated left hand position
	rightHand    Vec2 // current animated right hand position

	// catching tracks whether each hand is catching a ball this beat,
	// so the renderer can show a visual cue.
	leftCatching  bool
	rightCatching bool
}

// NewEngine creates a simulation engine for the given siteswap pattern.
//
// It distributes the pattern's objects across alternating hands so the
// simulation starts in a plausible "pre-thrown" state. For example, a
// 3-ball cascade starts with 2 balls in the left hand and 1 in the right.
//
// Educational note: In real juggling, the starting hand holds ceil(n/2)
// balls and the other holds floor(n/2). We mimic that here.
func NewEngine(pattern *Pattern) *Engine {
	e := &Engine{
		pattern:      pattern,
		beatDuration: defaultBeatDuration,
		speed:        1.0,
		leftHand:     Vec2{X: leftHandBaseX, Y: leftHandBaseY},
		rightHand:    Vec2{X: rightHandBaseX, Y: rightHandBaseY},
	}
	e.distributeBalls()
	return e
}

// distributeBalls creates ball objects and places them in alternating hands.
// Called during initialization and when the pattern changes.
func (e *Engine) distributeBalls() {
	n := e.pattern.NumObjects
	e.balls = make([]ball, n)

	for i := 0; i < n; i++ {
		// Alternate placement: even-index balls go to left hand, odd to right.
		hand := i % 2
		var pos Vec2
		if hand == 0 {
			pos = Vec2{X: leftHandBaseX, Y: leftHandBaseY}
		} else {
			pos = Vec2{X: rightHandBaseX, Y: rightHandBaseY}
		}

		e.balls[i] = ball{
			id:         i,
			color:      i % 8, // cycle through 8 palette colors
			inFlight:   false,
			heldByHand: hand,
			startPos:   pos,
			endPos:     pos,
			trail:      make([]Vec2, 0, trailLength),
		}
	}
}

// SetPattern resets the simulation with a new siteswap pattern.
// All timing is reset to zero and balls are redistributed.
func (e *Engine) SetPattern(pattern *Pattern) {
	e.pattern = pattern
	e.beat = 0
	e.beatTimer = 0
	e.time = 0
	e.leftCatching = false
	e.rightCatching = false
	e.leftHand = Vec2{X: leftHandBaseX, Y: leftHandBaseY}
	e.rightHand = Vec2{X: rightHandBaseX, Y: rightHandBaseY}
	e.distributeBalls()
}

// SetSpeed sets the playback speed multiplier, clamped to [0.1, 3.0].
//
// Speed works by scaling the delta-time passed to the simulation, so a
// speed of 2.0 means beats pass twice as fast. The parabolic arcs still
// look correct because we scale time uniformly.
func (e *Engine) SetSpeed(speed float64) {
	e.speed = math.Max(minSpeed, math.Min(maxSpeed, speed))
}

// SetPaused pauses or resumes the simulation.
// While paused, Tick still returns the current FrameData but does not
// advance any timers or trigger throws.
func (e *Engine) SetPaused(paused bool) {
	e.paused = paused
}

// ──────────────────────────────────────────────
// Tick — the main simulation step
// ──────────────────────────────────────────────

// Tick advances the simulation by dt seconds and returns a complete frame
// snapshot for the renderer.
//
// Call this once per animation frame. At 60 fps, dt ≈ 0.016 seconds.
// The returned FrameData is a value type — it is safe to hold onto or
// serialize without worrying about mutation.
//
// Simulation loop overview:
//  1. Scale dt by speed multiplier.
//  2. Advance the beat timer. When it overflows beatDuration, process a throw.
//  3. Update all in-flight ball positions via parabolic interpolation.
//  4. Animate hand positions with elliptical scooping.
//  5. Record ball trails.
//  6. Build and return the FrameData snapshot.
func (e *Engine) Tick(dt float64) FrameData {
	if !e.paused {
		scaledDt := dt * e.speed
		e.time += scaledDt
		e.beatTimer += scaledDt

		// Process beats. We use a loop because at very high speed or low
		// frame rate, multiple beats could elapse in a single tick.
		for e.beatTimer >= e.beatDuration {
			e.beatTimer -= e.beatDuration
			e.processThrow()
		}

		// Update in-flight ball positions.
		e.updateBallPositions()

		// Animate hands.
		e.updateHands()

		// Record trails for all balls.
		e.updateTrails()
	}

	return e.buildFrameData()
}

// ──────────────────────────────────────────────
// Throw processing
// ──────────────────────────────────────────────

// processThrow handles one beat of the siteswap pattern.
//
// Siteswap rule: on each beat, the current hand throws a ball with the
// throw value given by the pattern. The throw value determines:
//   - How many beats the ball stays in the air (flight time = throwValue beats)
//   - Which hand catches it (odd values cross, even values stay)
//   - How high it goes (height scales with throw value)
//
// A throw value of 0 means the hand is empty — nothing happens.
// A throw value of 1 is a quick handoff to the other hand.
// A throw value of 2 is a brief hold (ball stays in the same hand for 2 beats).
func (e *Engine) processThrow() {
	period := e.pattern.Period
	if period == 0 {
		e.beat++
		return
	}

	throwValue := e.pattern.Throws[e.beat%period]

	// Determine which hand is throwing on this beat.
	// Convention: even beats = left hand, odd beats = right hand.
	sourceHand := e.beat % 2

	// Reset catching flags.
	e.leftCatching = false
	e.rightCatching = false

	// Process any balls that are landing on this beat.
	e.processLandings()

	// A throw of 0 means "empty hand, do nothing."
	if throwValue == 0 {
		e.beat++
		return
	}

	// Determine destination hand.
	// Odd throw values cross to the other hand; even values return to the same hand.
	destHand := sourceHand
	if throwValue%2 != 0 {
		destHand = 1 - sourceHand
	}

	// Find a ball in the source hand to throw.
	ballIdx := e.findBallInHand(sourceHand)
	if ballIdx < 0 {
		// No ball available — this can happen transiently at simulation start
		// or with certain exotic patterns. Skip gracefully.
		e.beat++
		return
	}

	// Compute trajectory endpoints.
	startPos := e.handPosition(sourceHand)
	endPos := e.handBasePosition(destHand)

	// Peak height scales with throw value.
	// Higher throws go higher, giving a natural visual rhythm.
	peakHeight := heightPerThrow * float64(throwValue)

	// Launch the ball.
	b := &e.balls[ballIdx]
	b.throwBeat = e.beat
	b.throwValue = throwValue
	b.fromHand = sourceHand
	b.startPos = startPos
	b.endPos = endPos
	b.peakHeight = peakHeight
	b.inFlight = true
	b.heldByHand = -1

	e.beat++
}

// processLandings checks all in-flight balls and catches any that have
// completed their flight (i.e., the current beat equals their landing beat).
func (e *Engine) processLandings() {
	for i := range e.balls {
		b := &e.balls[i]
		if !b.inFlight {
			continue
		}

		// A ball thrown on beat T with throw value V lands on beat T+V.
		landingBeat := b.throwBeat + b.throwValue
		if landingBeat <= e.beat {
			// Ball has arrived (or is overdue). Catch it.
			destHand := b.fromHand
			if b.throwValue%2 != 0 {
				destHand = 1 - b.fromHand
			}

			b.inFlight = false
			b.heldByHand = destHand
			landPos := e.handPosition(destHand)
			b.startPos = landPos
			b.endPos = landPos

			// Set catching flag for visual feedback.
			if destHand == 0 {
				e.leftCatching = true
			} else {
				e.rightCatching = true
			}
		}
	}
}

// findBallInHand returns the index of a ball held by the given hand,
// or -1 if the hand is empty.
func (e *Engine) findBallInHand(hand int) int {
	for i := range e.balls {
		if !e.balls[i].inFlight && e.balls[i].heldByHand == hand {
			return i
		}
	}
	return -1
}

// ──────────────────────────────────────────────
// Ball position update (parabolic interpolation)
// ──────────────────────────────────────────────

// updateBallPositions is called each tick to keep held balls snapped to
// their respective hand positions. In-flight ball positions are computed
// on-the-fly by ballPosition() using parabolic interpolation, so no
// mutable position state needs updating for them here.
//
// The parabolic interpolation formula (applied in ballPosition):
//
//	t = flight progress from 0.0 (just thrown) to 1.0 (landing)
//	x = start.x + (end.x - start.x) * t              -- linear horizontal motion
//	y = start.y + (end.y - start.y) * t               -- linear vertical baseline
//	    - height * 4 * t * (1 - t)                     -- parabolic arc (subtract to go UP)
//
// The term 4*t*(1-t) peaks at 1.0 when t=0.5 (midpoint of flight).
// We subtract because in screen coordinates y=0 is the top of the screen.
//
// Educational note: This is the same math used in projectile motion,
// but simplified because siteswap timing is deterministic -- we know
// exactly where and when every ball will land.
func (e *Engine) updateBallPositions() {
	// Nothing to do for in-flight balls -- their positions are computed
	// from trajectory parameters by ballPosition(). We only need to
	// keep held balls tracking their hand's animated position.
}

// ballPosition computes the current position of ball at index i.
// This is a pure function of the ball's trajectory parameters and the
// current simulation time — it can be called any time without side effects.
func (e *Engine) ballPosition(i int) Vec2 {
	b := &e.balls[i]

	if !b.inFlight {
		// Ball is in a hand — return the hand's current position.
		return e.handPosition(b.heldByHand)
	}

	// Compute flight progress.
	flightTime := float64(b.throwValue) * e.beatDuration
	if flightTime <= 0 {
		return b.startPos
	}

	elapsed := (float64(e.beat-b.throwBeat) * e.beatDuration) + e.beatTimer
	t := elapsed / flightTime
	t = math.Max(0, math.Min(1, t))

	// Parabolic interpolation.
	x := b.startPos.X + (b.endPos.X-b.startPos.X)*t
	y := b.startPos.Y + (b.endPos.Y-b.startPos.Y)*t - b.peakHeight*4*t*(1-t)

	return Vec2{X: x, Y: y}
}

// ──────────────────────────────────────────────
// Hand animation
// ──────────────────────────────────────────────

// updateHands animates both hands in a subtle elliptical scooping motion.
//
// Real jugglers don't hold their hands still — they trace small circles
// (called "scoops") that help redirect incoming balls into outgoing throws.
// We simulate this with an ellipse centered on each hand's base position.
//
// The scoop phase is tied to the beat timer so hands move in rhythm with
// the throws. Each hand scoops on its own throwing beat:
//   - Left hand scoops on even beats
//   - Right hand scoops on odd beats
//
// The ellipse is parameterized by angle θ ∈ [0, 2π) over one beat:
//
//	dx = amplitudeX * sin(θ)    — horizontal: inward then outward
//	dy = amplitudeY * cos(θ)    — vertical: down then up (scoop shape)
//
// The sin/cos choice makes the hand go inward-and-down first (the "catch"
// portion) then outward-and-up (the "throw" portion), which matches real
// juggling hand paths.
func (e *Engine) updateHands() {
	progress := e.beatTimer / e.beatDuration
	theta := progress * 2 * math.Pi

	// Left hand scoops on even beats, rests on odd beats.
	// We blend between active scoop and rest to avoid jarring transitions.
	leftActive := 1.0
	if e.beat%2 != 0 {
		// Left hand is not throwing this beat — reduce scoop amplitude.
		leftActive = 0.3
	}
	e.leftHand = Vec2{
		X: leftHandBaseX + scoopAmplitudeX*math.Sin(theta)*leftActive,
		Y: leftHandBaseY + scoopAmplitudeY*math.Cos(theta)*leftActive,
	}

	// Right hand scoops on odd beats.
	rightActive := 1.0
	if e.beat%2 == 0 {
		rightActive = 0.3
	}
	// Mirror the horizontal motion for the right hand (scoop inward = leftward).
	e.rightHand = Vec2{
		X: rightHandBaseX - scoopAmplitudeX*math.Sin(theta)*rightActive,
		Y: rightHandBaseY + scoopAmplitudeY*math.Cos(theta)*rightActive,
	}
}

// handPosition returns the current animated position of the given hand.
func (e *Engine) handPosition(hand int) Vec2 {
	if hand == 0 {
		return e.leftHand
	}
	return e.rightHand
}

// handBasePosition returns the static base (rest) position of the given hand.
// Used as the target landing point for balls, since we want balls to arrive
// at the center of the hand's range of motion.
func (e *Engine) handBasePosition(hand int) Vec2 {
	if hand == 0 {
		return Vec2{X: leftHandBaseX, Y: leftHandBaseY}
	}
	return Vec2{X: rightHandBaseX, Y: rightHandBaseY}
}

// ──────────────────────────────────────────────
// Trail tracking
// ──────────────────────────────────────────────

// updateTrails appends the current position of each ball to its trail buffer.
// The trail is a fixed-size ring buffer of the last `trailLength` positions.
// The renderer draws these as a fading glow behind each ball.
//
// Educational note: Ring buffers are a common pattern in game engines for
// storing recent history (trails, input buffers, etc.) without allocations.
// Here we use a slice with a cap and trim the front when it exceeds the limit.
func (e *Engine) updateTrails() {
	for i := range e.balls {
		pos := e.ballPosition(i)
		b := &e.balls[i]

		b.trail = append(b.trail, pos)
		if len(b.trail) > trailLength {
			// Trim oldest entries. In a hot loop you'd use a ring buffer index,
			// but for 20 entries this copy is negligible.
			b.trail = b.trail[len(b.trail)-trailLength:]
		}
	}
}

// ──────────────────────────────────────────────
// State string computation
// ──────────────────────────────────────────────

// computeStateString builds a human-readable representation of the current
// juggling state — how many beats each ball has left before landing.
//
// In siteswap theory, the "state" (or "ladder diagram row") is a binary
// string showing which future beats have a ball scheduled to land. For
// example, state "11100" means balls will land on beats +1, +2, and +3
// but not +4 or +5.
//
// We compute a simplified version: a list of remaining flight times.
func (e *Engine) computeStateString() string {
	if e.pattern == nil || e.pattern.Period == 0 {
		return ""
	}

	// Find the maximum throw value to determine state width.
	maxThrow := 0
	for _, t := range e.pattern.Throws {
		if t > maxThrow {
			maxThrow = t
		}
	}
	if maxThrow == 0 {
		return "0"
	}

	// Build state as a binary landing schedule.
	// state[i] = 1 means a ball will land i+1 beats from now.
	state := make([]byte, maxThrow)
	for i := range state {
		state[i] = '0'
	}

	for idx := range e.balls {
		b := &e.balls[idx]
		if b.inFlight {
			landingBeat := b.throwBeat + b.throwValue
			offset := landingBeat - e.beat
			if offset > 0 && offset <= maxThrow {
				state[offset-1] = '1'
			}
		} else {
			// Ball in hand = landing on beat 0 (present). We mark position 0.
			if len(state) > 0 {
				state[0] = '1'
			}
		}
	}

	return string(state)
}

// ──────────────────────────────────────────────
// Frame data construction
// ──────────────────────────────────────────────

// buildFrameData assembles a complete FrameData snapshot from the current
// simulation state. This is the primary interface between the Go simulation
// and the JavaScript renderer.
//
// The FrameData is a plain struct with JSON tags, so calling
// json.Marshal(frameData) produces the exact JSON the frontend expects.
func (e *Engine) buildFrameData() FrameData {
	// Build ball snapshots.
	ballData := make([]BallData, len(e.balls))
	for i := range e.balls {
		b := &e.balls[i]
		pos := e.ballPosition(i)

		// Copy trail slice so the FrameData is independent of engine mutations.
		trail := make([]Vec2, len(b.trail))
		copy(trail, b.trail)

		ballData[i] = BallData{
			ID:       b.id,
			Position: pos,
			Color:    b.color,
			InHand:   !b.inFlight,
			Trail:    trail,
		}
	}

	// Build hand snapshots.
	hands := []HandData{
		{
			Position: e.leftHand,
			IsLeft:   true,
			Catching: e.leftCatching,
		},
		{
			Position: e.rightHand,
			IsLeft:   false,
			Catching: e.rightCatching,
		},
	}

	// Beat progress = how far we are through the current beat (0.0–1.0).
	beatProgress := 0.0
	if e.beatDuration > 0 {
		beatProgress = e.beatTimer / e.beatDuration
	}

	// Pattern string for display.
	patternStr := ""
	if e.pattern != nil {
		patternStr = e.pattern.Notation
	}

	numObjects := 0
	if e.pattern != nil {
		numObjects = e.pattern.NumObjects
	}

	return FrameData{
		Balls:        ballData,
		Hands:        hands,
		Beat:         e.beat,
		BeatProgress: beatProgress,
		State:        e.computeStateString(),
		Time:         e.time,
		Pattern:      patternStr,
		NumObjects:   numObjects,
		Paused:       e.paused,
		Speed:        e.speed,
	}
}
