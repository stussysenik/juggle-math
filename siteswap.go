// siteswap.go -- Siteswap Mathematics Engine
//
// Siteswap is a numeric notation system for juggling patterns invented in the
// 1980s independently by several people including Paul Klimek, Bruce Tiemann,
// and Michael Day. Each number in the notation represents the "throw value" --
// how many beats into the future a ball will next be thrown from the hand it
// lands in.
//
// KEY CONCEPTS:
//
//   Average Theorem: The number of objects in a siteswap pattern equals the
//   arithmetic mean of all throw values. For example, "531" uses
//   (5+3+1)/3 = 3 objects. This is the most fundamental theorem in siteswap
//   mathematics and provides an instant sanity check: if the average is not
//   an integer, the pattern is invalid.
//
//   Permutation Test: A siteswap is valid if and only if no two throws land
//   at the same time. Formally, the mapping i -> (i + throws[i]) mod period
//   must be a permutation of {0, 1, ..., period-1}. When two throws collide
//   (land on the same beat), the pattern is physically impossible.
//
//   State Representation: A juggling state is a binary string describing the
//   "landing schedule" -- which future beats already have a ball arriving.
//   A '1' at position k means a ball will land k+1 beats from now. Throws
//   transition between states. The set of reachable states and transitions
//   forms a directed graph called the state diagram.
//
//   Ground State: The state where the earliest possible beats are all
//   occupied. For n objects this is n consecutive 1-bits packed at the right
//   (lowest future beats). For example, 3 objects -> "111". The ground state
//   is important because most common patterns begin and end there, making
//   them composable.
//
//   Orbits: The throw permutation can be decomposed into disjoint cycles
//   (orbits). Each orbit is a set of beat indices that cyclically exchange
//   balls among themselves. Understanding orbits reveals the independent
//   sub-patterns within a siteswap.
//
//   Shannon's Juggling Theorem: Claude Shannon proved that for a juggler
//   with H hands, b objects, dwell time d (time a ball spends in a hand),
//   and vacant time v (time a hand is empty):
//       (d + v) * H = (d + f) * b
//   where f is the flight time. For two-handed juggling, d + v equals the
//   average throw value. This bridges the discrete siteswap world with
//   continuous physical timing.

package main

import (
	"fmt"
	"math/big"
	"sort"
	"strings"
)

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// Pattern represents a single siteswap juggling pattern with all of its
// computed mathematical properties and human-readable metadata. This is the
// primary data structure exchanged with the front-end simulator.
type Pattern struct {
	Notation    string `json:"notation"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Difficulty  int    `json:"difficulty"` // 1-5, where 1 is beginner and 5 is expert
	Throws      []int  `json:"throws"`
	NumObjects  int    `json:"numObjects"`
	Period      int    `json:"period"`
	IsValid     bool   `json:"isValid"`
	IsGround    bool   `json:"isGround"`
}

// StateTransition captures a single edge in the juggling state diagram.
// Reading these transitions in sequence tells you exactly how the landing
// schedule evolves beat-by-beat as throws are made.
type StateTransition struct {
	FromState string `json:"fromState"`
	Throw     int    `json:"throw"`
	ToState   string `json:"toState"`
}

// MathInfo is a comprehensive mathematical analysis of a siteswap pattern.
// It includes everything needed to explain and visualize why a pattern works
// (or does not work): the average theorem proof, permutation test steps,
// state diagram, orbit decomposition, and Shannon's theorem application.
type MathInfo struct {
	Notation        string            `json:"notation"`
	Throws          []int             `json:"throws"`
	Period          int               `json:"period"`
	NumObjects      int               `json:"numObjects"`
	AverageTheorem  string            `json:"averageTheorem"`  // e.g. "(5+3+1)/3 = 3"
	IsValid         bool              `json:"isValid"`
	ValidationError string            `json:"validationError"`
	PermutationTest []string          `json:"permutationTest"` // e.g. ["(0+5)%3=2", "(1+3)%3=1", "(2+1)%3=0"]
	LandingSchedule []int             `json:"landingSchedule"`
	States          []string          `json:"states"`
	Transitions     []StateTransition `json:"transitions"`
	IsGround        bool              `json:"isGround"`
	Orbits          [][]int           `json:"orbits"`
	ShannonTheorem  string            `json:"shannonTheorem"` // dwell/vacant hand analysis
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

// ParseSiteswap converts a siteswap notation string into a slice of integer
// throw values.
//
// Siteswap notation uses single characters for throw values:
//   - Digits '0'-'9' represent throw values 0 through 9
//   - Letters 'a'-'z' (case-insensitive) represent throw values 10 through 35
//
// A throw value of 0 means "no throw" (the hand is empty that beat), while
// higher values send the ball further into the future. For example:
//
//	"531" -> [5, 3, 1]   -- a classic 3-ball pattern
//	"b"   -> [11]         -- an 11-throw (very high single throw)
//	"a3"  -> [10, 3]      -- mix of letter and digit notation
//
// Returns an error if the notation is empty or contains invalid characters.
func ParseSiteswap(notation string) ([]int, error) {
	if len(notation) == 0 {
		return nil, fmt.Errorf("empty siteswap notation")
	}

	throws := make([]int, 0, len(notation))
	for i, ch := range notation {
		switch {
		case ch >= '0' && ch <= '9':
			throws = append(throws, int(ch-'0'))
		case ch >= 'a' && ch <= 'z':
			throws = append(throws, int(ch-'a')+10)
		case ch >= 'A' && ch <= 'Z':
			throws = append(throws, int(ch-'A')+10)
		default:
			return nil, fmt.Errorf("invalid character '%c' at position %d in siteswap notation", ch, i)
		}
	}
	return throws, nil
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

// ValidateSiteswap performs two-phase mathematical validation of a siteswap
// throw sequence.
//
// Phase 1 -- Average Theorem:
//
//	The number of objects must be an integer, which means the sum of all throw
//	values must be evenly divisible by the period (length of the sequence).
//	We use math/big.Rat for exact rational arithmetic to avoid any floating-
//	point rounding issues. For example, "532" has sum 10, period 3, and
//	10/3 is not an integer, so it fails.
//
// Phase 2 -- Permutation Test:
//
//	For each beat i in the pattern, compute the landing beat:
//	    landing(i) = (i + throws[i]) % period
//	If any two beats land on the same future beat, the pattern is invalid
//	because two balls would collide. Mathematically, the landing function
//	must be a bijection (permutation) on {0, 1, ..., period-1}.
//
// Returns (true, "") if the pattern is valid, or (false, errorMessage) with a
// human-readable explanation of why the pattern fails.
func ValidateSiteswap(throws []int) (bool, string) {
	period := len(throws)
	if period == 0 {
		return false, "empty throw sequence"
	}

	// Phase 1: Average Theorem using exact rational arithmetic.
	// We compute sum/period as a big.Rat and check if the denominator is 1.
	sum := 0
	for _, t := range throws {
		sum += t
	}

	rat := new(big.Rat).SetFrac(
		new(big.Int).SetInt64(int64(sum)),
		new(big.Int).SetInt64(int64(period)),
	)
	// A rational number is an integer iff its denominator (in reduced form) is 1.
	if !rat.IsInt() {
		return false, fmt.Sprintf(
			"average theorem fails: sum of throws (%d) divided by period (%d) is %s, which is not an integer",
			sum, period, rat.RatString(),
		)
	}

	// Phase 2: Permutation Test.
	// The mapping i -> (i + throws[i]) % period must be a permutation.
	landings := make(map[int]int) // landing beat -> source beat
	for i, t := range throws {
		land := (i + t) % period
		if prev, exists := landings[land]; exists {
			return false, fmt.Sprintf(
				"permutation test fails: beats %d and %d both land on beat %d (throws %d and %d)",
				prev, i, land, throws[prev], t,
			)
		}
		landings[land] = i
	}

	return true, ""
}

// ---------------------------------------------------------------------------
// Object Count
// ---------------------------------------------------------------------------

// ComputeNumObjects calculates the number of juggling objects (balls, clubs,
// rings, etc.) required for a siteswap pattern.
//
// By the Average Theorem, the number of objects equals the arithmetic mean of
// the throw values: numObjects = sum(throws) / period. This function assumes
// the pattern has already been validated (i.e., the division is exact).
//
// For example:
//
//	[5, 3, 1] -> (5+3+1)/3 = 3 objects
//	[4]       -> 4/1       = 4 objects
//	[4, 4, 1] -> (4+4+1)/3 = 3 objects
func ComputeNumObjects(throws []int) int {
	if len(throws) == 0 {
		return 0
	}
	sum := 0
	for _, t := range throws {
		sum += t
	}
	return sum / len(throws)
}

// ---------------------------------------------------------------------------
// State Computation
// ---------------------------------------------------------------------------

// ComputeStates builds the state diagram for a siteswap pattern.
//
// A juggling "state" is a binary string of length equal to the maximum throw
// value in the pattern. Each position represents a future beat:
//   - '1' at position k means a ball is scheduled to land k+1 beats from now
//   - '0' at position k means that future beat is free
//
// On each beat, the juggler:
//  1. Looks at the leftmost bit of the state (position 0). If it is '1', a
//     ball has arrived and must be thrown. If '0', the hand is empty.
//  2. Shifts the entire state left by one position (time advances).
//  3. If a ball was caught (step 1), applies the throw by setting the bit at
//     position (throwValue - 1) to '1' in the new state.
//
// This process generates a sequence of states and transitions that fully
// describe the pattern's temporal structure.
//
// Returns the list of states visited (one per beat of the pattern) and the
// list of transitions (state + throw -> next state).
func ComputeStates(throws []int) ([]string, []StateTransition) {
	period := len(throws)
	if period == 0 {
		return nil, nil
	}

	// Determine state width: the maximum throw value in the pattern.
	// If all throws are 0, width is 1 (we need at least one bit).
	maxThrow := 0
	for _, t := range throws {
		if t > maxThrow {
			maxThrow = t
		}
	}
	if maxThrow == 0 {
		// Pattern of all zeros: no objects. State is just "0".
		states := make([]string, period)
		transitions := make([]StateTransition, period)
		for i := 0; i < period; i++ {
			states[i] = "0"
			transitions[i] = StateTransition{
				FromState: "0",
				Throw:     0,
				ToState:   "0",
			}
		}
		return states, transitions
	}

	width := maxThrow

	// Build the initial ground state for numObjects balls.
	// Ground state has numObjects 1-bits packed at the rightmost positions.
	numObjects := ComputeNumObjects(throws)
	state := make([]int, width)
	for i := 0; i < numObjects && i < width; i++ {
		// Rightmost positions: index (width - 1 - i) in our left-to-right representation
		// Actually, we represent position 0 as the nearest future beat (leftmost).
		// Ground state: positions 0..numObjects-1 are '1', rest are '0'.
		state[i] = 1
	}

	stateToString := func(s []int) string {
		b := make([]byte, len(s))
		for i, v := range s {
			if v == 1 {
				b[i] = '1'
			} else {
				b[i] = '0'
			}
		}
		return string(b)
	}

	states := make([]string, 0, period)
	transitions := make([]StateTransition, 0, period)

	for beat := 0; beat < period; beat++ {
		fromStr := stateToString(state)
		states = append(states, fromStr)

		throwVal := throws[beat]

		// The leftmost bit tells us if a ball has arrived.
		// Shift left: drop position 0, append a 0 at the end.
		newState := make([]int, width)
		copy(newState, state[1:])
		// newState[width-1] is already 0 from make.

		// If we are throwing (throwVal > 0), mark the landing position.
		if throwVal > 0 {
			// The ball lands throwVal beats from now. After the shift, that
			// corresponds to index (throwVal - 1) in the new state.
			newState[throwVal-1] = 1
		}

		toStr := stateToString(newState)
		transitions = append(transitions, StateTransition{
			FromState: fromStr,
			Throw:     throwVal,
			ToState:   toStr,
		})

		state = newState
	}

	return states, transitions
}

// ---------------------------------------------------------------------------
// Ground State Detection
// ---------------------------------------------------------------------------

// IsGroundState checks whether a binary state string represents the ground
// state for some number of objects.
//
// The ground state is defined as having all '1' bits packed at the leftmost
// (nearest future) positions with all '0' bits trailing. For n objects in a
// state of width w, the ground state is:
//
//	"111...1000...0"
//	 <- n -> <- w-n ->
//
// Equivalently, once we encounter the first '0' scanning left to right,
// there must be no more '1' bits after it.
//
// Examples:
//
//	"111"  -> true  (3-ball ground state)
//	"1100" -> true  (2-ball ground state in width-4)
//	"0111" -> false (1-bits not packed to the left)
//	"1010" -> false (1-bits not contiguous)
//	""     -> true  (trivially ground, 0 objects)
func IsGroundState(state string) bool {
	if len(state) == 0 {
		return true
	}
	// Find the first '0'. Everything before it must be '1',
	// and everything from it onward must be '0'.
	seenZero := false
	for _, ch := range state {
		if ch == '0' {
			seenZero = true
		} else if ch == '1' && seenZero {
			return false
		}
	}
	return true
}

// ---------------------------------------------------------------------------
// Orbit Decomposition
// ---------------------------------------------------------------------------

// ComputeOrbits decomposes the throw permutation into disjoint cycles
// (orbits).
//
// In siteswap mathematics, each beat index i maps to a landing beat
// (i + throws[i]) % period. This mapping is a permutation of
// {0, 1, ..., period-1} for any valid siteswap. Decomposing this permutation
// into cycles reveals independent sub-patterns.
//
// For example, in "531":
//
//	Beat 0 -> (0+5)%3 = 2
//	Beat 1 -> (1+3)%3 = 1
//	Beat 2 -> (2+1)%3 = 0
//
// The permutation is {0->2, 1->1, 2->0}, which decomposes into cycles:
//
//	[0, 2]  -- beats 0 and 2 exchange a ball between them
//	[1]     -- beat 1 is a fixed point (the ball returns to the same beat)
//
// Each orbit corresponds to a subset of balls that cycle among a specific set
// of beats independently of the other balls.
func ComputeOrbits(throws []int) [][]int {
	period := len(throws)
	if period == 0 {
		return nil
	}

	// Build the landing permutation.
	perm := make([]int, period)
	for i, t := range throws {
		perm[i] = (i + t) % period
	}

	visited := make([]bool, period)
	var orbits [][]int

	for start := 0; start < period; start++ {
		if visited[start] {
			continue
		}

		// Trace the cycle starting at 'start'.
		var orbit []int
		j := start
		for {
			visited[j] = true
			orbit = append(orbit, j)
			j = perm[j]
			if j == start {
				break
			}
		}
		orbits = append(orbits, orbit)
	}

	// Sort orbits by their smallest element for deterministic output.
	sort.Slice(orbits, func(a, b int) bool {
		return orbits[a][0] < orbits[b][0]
	})

	return orbits
}

// ---------------------------------------------------------------------------
// Full Mathematical Analysis
// ---------------------------------------------------------------------------

// GetMathDetails computes a comprehensive mathematical analysis of a siteswap
// pattern and returns it as a MathInfo struct.
//
// This function is the main entry point for the front-end to request all
// mathematical information about a pattern in a single call. It computes:
//
//   - The average theorem proof string (e.g., "(5+3+1)/3 = 3")
//   - Full permutation test with step-by-step working
//   - The landing schedule (which beat each throw lands on)
//   - The complete state diagram (states and transitions)
//   - Whether the pattern starts in the ground state
//   - Orbit decomposition of the throw permutation
//   - Shannon's juggling theorem application
//
// If the pattern is invalid, the function still returns as much information
// as it can compute, along with the validation error message.
func GetMathDetails(throws []int, notation string) MathInfo {
	period := len(throws)

	info := MathInfo{
		Notation: notation,
		Throws:   throws,
		Period:   period,
	}

	if period == 0 {
		info.ValidationError = "empty throw sequence"
		return info
	}

	// --- Average Theorem ---
	sum := 0
	for _, t := range throws {
		sum += t
	}

	// Build the human-readable average theorem string.
	// Format: "(t0+t1+...+tn)/period = average"
	parts := make([]string, period)
	for i, t := range throws {
		parts[i] = fmt.Sprintf("%d", t)
	}

	rat := new(big.Rat).SetFrac(
		new(big.Int).SetInt64(int64(sum)),
		new(big.Int).SetInt64(int64(period)),
	)

	if rat.IsInt() {
		numObjects := sum / period
		info.NumObjects = numObjects
		info.AverageTheorem = fmt.Sprintf("(%s)/%d = %d", strings.Join(parts, "+"), period, numObjects)
	} else {
		info.AverageTheorem = fmt.Sprintf("(%s)/%d = %s (not an integer!)", strings.Join(parts, "+"), period, rat.RatString())
	}

	// --- Validation ---
	isValid, validationErr := ValidateSiteswap(throws)
	info.IsValid = isValid
	info.ValidationError = validationErr

	// --- Permutation Test (step by step) ---
	permSteps := make([]string, period)
	landingSchedule := make([]int, period)
	for i, t := range throws {
		land := (i + t) % period
		landingSchedule[i] = land
		permSteps[i] = fmt.Sprintf("(%d+%d)%%%d=%d", i, t, period, land)
	}
	info.PermutationTest = permSteps
	info.LandingSchedule = landingSchedule

	// --- State Diagram ---
	// Only compute states if the pattern is valid (states depend on a
	// consistent landing schedule).
	if isValid {
		states, transitions := ComputeStates(throws)
		info.States = states
		info.Transitions = transitions

		// Check if the first state is the ground state.
		if len(states) > 0 {
			info.IsGround = IsGroundState(states[0])
		}

		// --- Orbits ---
		info.Orbits = ComputeOrbits(throws)
	}

	// --- Shannon's Juggling Theorem ---
	// Shannon's theorem: (d + v) * H = (d + f) * b
	// For 2-handed juggling (H=2), assuming standard dwell ratio:
	//   d + v = average throw value (the time between successive throws by
	//           the same hand, which equals the siteswap average for
	//           alternating patterns)
	//   b = number of objects
	//
	// The "typical" assumption is d (dwell time, how long a ball stays in
	// the hand) is approximately 1 beat for asynchronous patterns.
	if isValid && period > 0 {
		avg := sum / period
		if avg > 0 {
			// Standard 2-hand async: d + v = avg, d ~ 1, v = avg - 1
			// f (flight time) = avg - 1 for a simple cascade-type pattern
			// Verification: (d+v)*H = (d+f)*b -> avg*2 = avg*b ... only if f = avg-d
			// Actually, Shannon: (d+v)/H = (d+f)/b, with H=2:
			//   b/H = (d+f)/(d+v) ... or equivalently d+v = avg for 2-hand async.
			d := 1 // typical dwell = 1 beat
			v := avg - d
			if v < 0 {
				v = 0
				d = avg
			}
			info.ShannonTheorem = fmt.Sprintf(
				"Shannon's theorem (2 hands, %d objects): "+
					"with average throw = %d, dwell d = %d beat(s), vacant v = %d beat(s), "+
					"d + v = %d. Flight time f = throw - d. "+
					"Ratio check: b/(b-d) = %d/(%d-%d) hands needed per throw cycle.",
				info.NumObjects, avg, d, v, d+v,
				info.NumObjects, info.NumObjects, d,
			)
		} else {
			info.ShannonTheorem = "All throws are 0: no objects in flight, Shannon's theorem is trivially satisfied."
		}
	}

	return info
}

// ---------------------------------------------------------------------------
// Pattern Library
// ---------------------------------------------------------------------------

// GetPatternLibrary returns a curated collection of 12 classic siteswap
// patterns ranging from beginner to expert difficulty.
//
// These patterns are the "standards" of the juggling world -- the ones that
// every juggler learns and that appear in every siteswap tutorial. They are
// ordered roughly by difficulty and serve as both a learning resource and a
// set of presets for the simulator.
//
// Each pattern is fully populated: the throw sequence is parsed, the number
// of objects is computed, validity is checked, and the ground-state property
// is determined. This means the front-end can display complete mathematical
// information for any library pattern without additional computation.
func GetPatternLibrary() []Pattern {
	type entry struct {
		notation    string
		name        string
		description string
		difficulty  int
	}

	library := []entry{
		{"3", "Cascade", "3-ball cascade: the fundamental juggling pattern where balls cross from hand to hand", 1},
		{"4", "Fountain", "4-ball fountain: each hand juggles 2 balls independently in columns", 2},
		{"5", "5-Ball Cascade", "5-ball cascade: the holy grail for intermediate jugglers, requiring speed and precision", 3},
		{"51", "Shower 3", "3-ball shower: all balls travel in a circle, one hand throws high while the other passes quickly", 2},
		{"42", "Two-in-One", "2 balls in one hand alternating with 2 crossing: a gateway to fountain patterns", 1},
		{"441", "Half-Box", "3-ball half box: a building block for box and other shape-based patterns", 2},
		{"531", "Classic 531", "3-ball 531: a classic siteswap trick combining a high throw, a medium throw, and a quick pass", 2},
		{"423", "Burke's Barrage Timing", "3-ball pattern with Burke's Barrage timing: introduces throw-height variation", 2},
		{"534", "4-Ball Trick", "4-ball trick pattern: an intermediate 4-ball siteswap with mixed throw heights", 3},
		{"744", "5-Ball Trick", "5-ball pattern using 7-4-4 timing: a stepping stone toward advanced 5-ball tricks", 4},
		{"97531", "5-Ball Cascade Variation", "5-ball cascade variation with descending throw heights: a demanding expert-level pattern", 5},
		{"753", "5-Ball Pattern", "5-ball pattern with 7-5-3 timing: requires smooth rhythm and height control", 4},
	}

	patterns := make([]Pattern, 0, len(library))

	for _, e := range library {
		throws, err := ParseSiteswap(e.notation)
		if err != nil {
			// Should never happen for our hardcoded library, but be safe.
			continue
		}

		isValid, _ := ValidateSiteswap(throws)
		numObjects := ComputeNumObjects(throws)

		// Determine ground state from the computed states.
		isGround := false
		if isValid {
			states, _ := ComputeStates(throws)
			if len(states) > 0 {
				isGround = IsGroundState(states[0])
			}
		}

		patterns = append(patterns, Pattern{
			Notation:    e.notation,
			Name:        e.name,
			Description: e.description,
			Difficulty:  e.difficulty,
			Throws:      throws,
			NumObjects:  numObjects,
			Period:      len(throws),
			IsValid:     isValid,
			IsGround:    isGround,
		})
	}

	return patterns
}
