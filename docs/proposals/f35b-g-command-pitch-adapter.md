# F-35B Conventional G-Command Pitch Adapter Proposal (P1 -> I1 Handoff)

## 1. Overview & Ownership Boundary

This proposal hands the integration owner (**I1**) a narrow, conflict-free XML adapter and host wiring contract for the standalone F-35B conventional G-command pitch controller implemented in `@0sfs/controls/f35bPitchController`.

- **Standalone controller module**: `controls/src/f35bPitchController.ts` (exported as `@0sfs/controls/f35bPitchController`), with unit + synthetic-plant regression coverage in `controls/tests/f35bPitchController.test.ts`.
- **Two unified diff patches for the F-35B XML variants** (verified clean with `git apply --check` against `F-35B` base `1339baa`):
  - `docs/proposals/patches/f35b-jsbsim-g-command-pitch.patch` (`F-35B-jsbsim.xml`)
  - `docs/proposals/patches/f35b-jsbsim-empirical-g-command-pitch.patch` (`F-35B-jsbsim-empirical.xml`)
- **Real-WASM verification harnesses**:
  - `scripts/validation/f35b/record-legacy-pitch-traces.mjs` (records unmodified Legacy and Manual replays from both native variants into `build/f35b-g-command-pitch/legacy-traces.json`)
  - `scripts/validation/f35b/verify-pitch-controller.mjs` (applies the XML adapter in MEMFS only and verifies 46 real-WASM checks across both variants into `build/f35b-g-command-pitch/g-command-verification-traces.json`)
- **Explicitly untouched by P1**: Both tracked F-35B FCS XML files and all `fly` app composition files remain untouched on this branch so parallel owners (R2 roll, I1 integration) can merge cleanly.

## 2. Verified Sign & Semantics Contract

All signs were verified directly in JSBSim WASM on both `F-35B-jsbsim` and `F-35B-jsbsim-empirical`:

| Signal | JSBSim Property | Sign Convention | Role |
|---|---|---|---|
| Effective pitch axis | Host shaped stick (`[-1, +1]`) | `-` = pull (nose up, `> +1 g`), `0` = exact `+1 g`, `+` = push (nose down, `< +1 g`) | Pilot load-factor request |
| Measured CG normal load factor | `accelerations/Nz` | Positive **UP** (`+1.0 g` level, `+4.2 g` pull, `-2.0 g` push) | Closed-loop control feedback |
| Pilot-seat load factor | `-accelerations/n-pilot-z-norm` | Raw property is positive **DOWN** (`-1.0` level); negate for positive-up G | Optional display telemetry only (never enters control loop) |
| Angle of attack | `aero/alpha-rad` | Positive nose above relative wind | Inner AoA feedback & envelope protection |
| Body pitch rate | `velocities/q-rad_sec` | Positive nose up | Inner pitch-rate damping |
| Elevator command / position | `fcs/pitch-external-cmd-norm` / `fcs/elevator-pos-norm` | `-` = trailing edge up (nose up), `+` = trailing edge down (nose down) | Bounded actuator command (`±1` -> `±0.79 rad`, `60 deg/s` actuator) |

### Handling & Trim Semantics

- **Exact `+1 g` at effective center**: `applyAxisDeadzone` guarantees exact `+0` inside a spring-centered deadzone, and `mapPitchAxisToRequestedG(0)` returns exact `1`. Full pull (`-1`) requests `+7.0 g`; full push (`+1`) requests `-3.0 g`, intersected with the instantaneous aerodynamic feasible G envelope (`computeFeasibleGEnvelope`) for `[alphaMinRad = -10°, alphaMaxRad = +24°]`.
- **No implicit wing-level or altitude capture**: Releasing the pitch stick in a `60°` bank holds `+1.0 g` without rolling wings level or pitching up to arrest descent.
- **Single trim owner**: While `stepF35BPitchController` returns `ownsPitchTrim === true`, its internal `trimAlphaRad` integrator is the sole longitudinal trim owner and generic `stepPitchAutoTrim` **must stand down** (and reset its captured trim state). Generic `stepPitchAutoTrim` resumes only when `ownsPitchTrim === false` (e.g. Legacy mode).
- **Pure functional fixed-step law**: `stepF35BPitchController(prevState, input)` never mutates `prevState`, so hosts can commit `out.state` only on accepted physics steps (zero double-integration across paused/skipped/replayed ticks).

## 3. Narrow XML Adapter Design

Each variant patch modifies only 3 narrow anchors in the `Pitch` channel and top-level `<flight_control>` property list (zero overlap with the `Roll`, `Yaw`, `STOVL`, `Flaps`, or `LEF` channels):

1. **Two new properties** (default `0`, so unconfigured hosts stay 100% Legacy):
   - `fcs/pitch-law-mode`: `0` = Legacy native FBW pitch law, `1` = external bounded actuator command.
   - `fcs/pitch-external-cmd-norm`: bounded normalized elevator actuator target (`[-1, +1]`).
2. **Legacy integrator reset while external law owns pitch**:
   - In `<switch name="elevator trigger">`, reset `g load i` (`value="-1"`) when `fcs/fbw-enabled eq 0` **OR** `fcs/pitch-law-mode eq 1`. This prevents stale windup in the native legacy integrator if the pilot later switches back to Legacy mode.
3. **Guarded external actuator switch**:
   - Clamps `fcs/pitch-external-cmd-norm` to `[-1, +1]` in `<pure_gain name="pitch external command clamped">`.
   - Adds one `<test logic="AND">` branch to `<switch name="pitch actuator command">` requiring all four conditions simultaneously:
     - `fcs/pitch-law-mode eq 1`
     - `fcs/fbw-enabled gt 0.5`
     - `fcs/stovl-pos-norm le 0`
     - `fcs/stovl-cmd-norm le 0`

Because `fcs/pitch-actuator-command` feeds the existing `elevator command rad` (`±0.79 rad`) and `elevator actuator` (`60 deg/s` rate limit), actuator kinematics, aerodynamic tables, Manual direct mode, and all STOVL pitch augmentation / nozzle mixing stay 100% native.

### Applying the Patches (in `/Users/felg/gh/0sfs/F-35B`)

```bash
git apply docs/proposals/patches/f35b-jsbsim-g-command-pitch.patch
git apply docs/proposals/patches/f35b-jsbsim-empirical-g-command-pitch.patch
npm run validate
```

## 4. Narrow Host Wiring Recipe for I1 (`fly` & `controls/src/settings.ts`)

1. **Parameter / setting** (in `controls/src/settings.ts` or aircraft control settings):
   - Add `osfs.aircraft.pitchMode` (`"g-command" | "legacy"`, default `"g-command"` for F-35B conventional FBW; Legacy remains one click away).
2. **Per-step wiring** (inside `fly/src/flight/createFlightSimApp.ts` fixed-step JSBSim loop, F-35B profiles only):
   - Determine pitch axis owner from `controlArbiter` (`"pilot" | "our-ap" | "ardupilot"`).
   - Read live F-35B JSBSim properties:
     - `nzCg = get("accelerations/Nz")`
     - `pilotG = -get("accelerations/n-pilot-z-norm")` (display only)
     - `alphaRad = get("aero/alpha-rad")`, `pitchRateRadS = get("velocities/q-rad_sec")`
     - `qbarPsf = get("aero/qbar-psf")`, `vtFps = get("velocities/vt-fps")`, `mach = get("velocities/mach")`
     - `weightLbs = get("inertia/weight-lbs")`, `flapRad = get("fcs/tef-pos-rad")`, `elevatorPosNorm = get("fcs/elevator-pos-norm")`
     - `fbwEnabled = get("fcs/fbw-enabled") > 0.5`, `stovlPosNorm = get("fcs/stovl-pos-norm")`, `stovlCmdNorm = get("fcs/stovl-cmd-norm")`
   - Call `stepF35BPitchController(pitchState, { dtSec, pitchMode, fbwEnabled, owner, onGround, stovlPosNorm, stovlCmdNorm, elevatorAxis: shapedPilotElevator, axisDeadzone, nzCg, pilotG, alphaRad, pitchRateRadS, qbarPsf, vtFps, mach, weightLbs, flapRad, elevatorPosNorm, reset })`.
   - **Single trim ownership**:
     - If `pitchOut.ownsPitchTrim` is `true`, **skip** `stepPitchAutoTrim` and reset `pitchAutoTrimState` so generic auto-trim never fights G-command.
     - If `pitchOut.ownsPitchTrim` is `false`, keep existing `stepPitchAutoTrim` behavior unchanged.
   - **Write only the two adapter properties**:
     - `set("fcs/pitch-law-mode", pitchOut.useExternalCommand ? 1 : 0)`
     - `set("fcs/pitch-external-cmd-norm", pitchOut.elevatorCmdNorm)`
   - **Commit state** (`pitchState = pitchOut.state`) only after the physics step succeeds; call `resetF35BPitchControllerState()` on aircraft switch, scenario reset, or teleport/relocation.
   - **Non-F-35B aircraft**: never write `fcs/pitch-law-mode` or alter C172/other aircraft paths.

## 5. Verification Evidence Summary

### Legacy Replay Baseline (`build/f35b-g-command-pitch/legacy-traces.json`)

Recorded on both unmodified variants before any adapter patch:
- **Sign verification**: `accelerations/Nz` confirmed positive UP (`+1.012 / +0.997` level, `+4.265 / +4.196` on `-0.5` pull, `-1.964 / -2.002` on `+0.5` push); `accelerations/n-pilot-z-norm` confirmed positive DOWN (`-1.007 / -0.992` level).
- **Legacy FBW with `autoTrim: true`**: Pulling/pushing winds `pitchTrim` to `-0.797 / +0.423`, leaving the aircraft stuck at `24.8°` AoA / `-2.91 g` after stick release.
- **Legacy FBW with `autoTrim: false`**: Neutral stick holds AoA proportional to `-pitchTrim`, drifting to `0.75 g` as speed decays.

### Real-WASM Model-in-Loop Verification (`build/f35b-g-command-pitch/g-command-verification-traces.json`)

**46 / 46 checks passed** (23 scenarios × 2 native variants `F-35B-jsbsim` and `F-35B-jsbsim-empirical`):

| Scenario | Plant (`F-35B-jsbsim`) | Empirical (`F-35B-jsbsim-empirical`) | Result |
|---|---|---|---|
| Legacy replay parity (`pitchMode="legacy"`) | `maxNzDiff = 0`, `maxElevDiff = 0` | `maxNzDiff = 0`, `maxElevDiff = 0` | PASS |
| Manual / direct parity (`control-law-mode=1`) | `maxNzDiff = 0`, `maxElevDiff = 0` | `maxNzDiff = 0`, `maxElevDiff = 0` | PASS |
| Pull-hold-release `300 kt` (`+4.0 g` -> `+1.0 g`) | hold `3.89 g`, settle `1.2 s`, err `0.001 g` | hold `3.86 g`, settle `1.3 s`, err `0.0001 g` | PASS |
| Push-hold-release `300 kt` (`-1.0 g` -> `+1.0 g`) | hold `-0.94 g`, settle `0.9 s`, err `0.014 g` | hold `-0.92 g`, settle `0.9 s`, err `0.013 g` | PASS |
| Unreachable pull `180 kt` (`+7 g` req, AoA capped) | `gLimited=true`, peak `22.0°`, settle `2.1 s` | `gLimited=true`, peak `21.9°`, settle `2.0 s` | PASS |
| Unreachable push `180 kt` (`-3 g` req, AoA capped) | `gLimited=true`, min `-8.5°`, settle `1.5 s` | `gLimited=true`, min `-8.4°`, settle `1.5 s` | PASS |
| Speed sweep `200 / 450 / 600 kt` | settle `2.1 / 0.9 / 0.9 s`, err `≤ 0.016 g` | settle `2.0 / 0.9 / 1.0 s`, err `≤ 0.013 g` | PASS |
| Weight sweep `34k / 50k lb` | settle `0.9 / 1.0 s`, err `≤ 0.011 g` | settle `0.9 / 1.1 s`, err `≤ 0.010 g` | PASS |
| Banked `60°` release (`1 g`, no wing-level/alt-cap) | bank `57.4°`, drop `94.8 ft`, settle `1.4 s`, err `0.013 g` | bank `57.5°`, drop `116.1 ft`, settle `0.7 s`, err `0.013 g` | PASS |
| Keyboard `smooth` & `rate`, spring axis deadzone | settle `1.2–2.0 s`, exact `1.0 g` in deadzone | settle `1.2–1.9 s`, exact `1.0 g` in deadzone | PASS |
| Ownership transitions (AP, Manual, Reset) | `maxAbsHandoffStep = 0`, settle `0–2.2 s` | `maxAbsHandoffStep = 0`, settle `0–2.1 s` | PASS |
| STOVL 60 kt conversion, hover pulse, round-trip | all STOVL bypassed, `maxAbsHandoffStep = 0`, settle `0.6 s` | all STOVL bypassed, `maxAbsHandoffStep = 0`, settle `0.5 s` | PASS |
| Low dynamic pressure airborne (`qbar` fade) | `everLowQbar=true`, all finite & bounded | `everLowQbar=true`, all finite & bounded | PASS |
| `60 Hz` step-rate parity | settle `1.2 s`, err `0.010 g` | settle `1.4 s`, err `0.004 g` | PASS |

### Unit & Synthetic-Plant Tests

- `controls/tests/f35bPitchController.test.ts` + `autoTrim.test.ts` + `applyFlightControls.test.ts`: **39 / 39 passed**.

## 6. Mandatory Integration Gates for I1 Before Merge

Before enabling G-command in `fly`, I1 must run and pass all of the following on the integrated branch:

1. **Both F-35B WASM suites** (covers STOVL hover, 60 kt conversion, short takeoff, lift fan, roll/yaw/pitch, and both engine variants):
   ```bash
   ./node_modules/.bin/vitest run --configLoader native --maxWorkers=2 \
     src/flight/jsbsim/f35b.integration.test.ts \
     src/flight/jsbsim/f35bEngineModels.integration.test.ts
   ```
2. **F-35B mod manifest & XML validation**:
   ```bash
   npm run validate   # in F-35B/
   ```
3. **Controls unit suite** (including `f35bPitchController.test.ts`, `autoTrim.test.ts`, `applyFlightControls.test.ts`):
   ```bash
   ./node_modules/.bin/vitest run --configLoader native --maxWorkers=2 \
     ../controls/tests/f35bPitchController.test.ts \
     ../controls/tests/autoTrim.test.ts \
     ../controls/tests/applyFlightControls.test.ts
   ```
4. **Integrated Legacy & Manual parity check**: confirm `pitchMode = "legacy"` and `control-law-mode = 1` (Manual) reproduce baseline native traces with zero deviation and that `stepPitchAutoTrim` never modifies `pitchTrim` while `ownsPitchTrim === true`.
5. **Combined P1 + R2 check**: once R2's roll-rate command is also merged, run banked-turn + pull/release combined maneuvers to verify pitch/roll decoupling and zero XML channel conflicts.
