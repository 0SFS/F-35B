// Real-WASM isolated model-in-loop verification harness for the F-35B G-command pitch controller.
// Tests BOTH native variants (F-35B-jsbsim coupled plant and F-35B-jsbsim-empirical) using an
// in-memory (MEMFS) narrow XML adapter patch — tracked XML files remain completely untouched.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSBSimSdk } from "../../../../fly/node_modules/@felipegalind0/jsbsim/dist/index.js";
import { wasmBinaryUrl, wasmModuleUrl } from "../../../../fly/node_modules/@felipegalind0/jsbsim/dist/wasm.js";
import {
  applyStickExpo,
  createKeyboardAxisState,
  stepKeyboardAxis,
} from "../../../../controls/src/keyboardStickResponse.ts";
import {
  createAutoTrimState,
  stepPitchAutoTrim,
} from "../../../../controls/src/autoTrim.ts";
import {
  createF35BPitchControllerState,
  stepF35BPitchController,
} from "../../../../controls/src/f35bPitchController.ts";
import {
  createOurAutopilotState,
  stepOurAutopilot,
} from "../../../../autopilot/src/ourAutopilot.ts";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const f35bRoot = path.resolve(scriptDir, "../../..");
const flyRoot = path.resolve(f35bRoot, "../fly");
const outDir = path.join(f35bRoot, "build/f35b-g-command-pitch");
await mkdir(outDir, { recursive: true });

const DT = 1 / 120;
const RAD_TO_DEG = 180 / Math.PI;

const DEFAULT_KEYBOARD_SETTINGS = {
  mode: "smooth",
  expo: 0,
  smoothResponseSec: 0.375,
  smoothReturnSec: 0.375,
  rateTimeToFull: 0.6,
  rateTimeToCenter: 0.25,
  rateAccelAfterSec: 0.35,
  rateAccelMultiplier: 2.5,
  rateMaxDeflection: 1,
  assistRollRateDeg: 45,
  assistPitchRateDeg: 20,
  assistYawRateDeg: 20,
  assistKp: 0.8,
  assistKi: 0.15,
  assistKd: 0.02,
  assistMaxDeflection: 1,
};

const DEFAULT_AUTO_TRIM_TUNING = {
  maxRate: 0.35,
  gain: 1.25,
  deadband: 0.04,
  filterSeconds: 0.08,
  authorityPsf: 20,
  minVtFps: 80,
};

/**
 * Applies the narrow F-35B pitch adapter patch to an XML string in memory (MEMFS only).
 * Does NOT touch tracked files on disk.
 */
export function applyPitchAdapterXmlPatch(xml) {
  const propAnchor = '        <property value="0">fcs/control-law-mode</property>';
  if (!xml.includes(propAnchor)) {
    throw new Error("XML missing fcs/control-law-mode property anchor.");
  }
  const propPatch = `${propAnchor}
        <!-- 0SFS conventional pitch law adapter: 0 = Legacy native FBW pitch law,
             1 = external bounded actuator command (fcs/pitch-external-cmd-norm) in
             conventional airborne FBW only. Manual and STOVL paths stay native. -->
        <property value="0">fcs/pitch-law-mode</property>
        <property value="0">fcs/pitch-external-cmd-norm</property>`;

  const triggerAnchor = `            <switch name="elevator trigger">
                <default value="1"/>
                <test value="-1">fcs/fbw-enabled eq 0</test>
                <test value="0">
                    velocities/vc-kts lt 5.0
                </test>
            </switch>`;
  if (!xml.includes(triggerAnchor)) {
    throw new Error("XML missing elevator trigger anchor.");
  }
  const triggerPatch = `            <switch name="elevator trigger">
                <default value="1"/>
                <test logic="OR" value="-1">
                    fcs/fbw-enabled eq 0
                    fcs/pitch-law-mode eq 1
                </test>
                <test value="0">
                    velocities/vc-kts lt 5.0
                </test>
            </switch>`;

  const switchAnchor = `            <switch name="pitch actuator command">
              <default value="fcs/g-load-command"/>
              <test value="fcs/pitch-manual-command">fcs/fbw-enabled eq 0</test>
            </switch>`;
  if (!xml.includes(switchAnchor)) {
    throw new Error("XML missing pitch actuator command anchor.");
  }
  const switchPatch = `            <pure_gain name="pitch external command clamped">
              <input>fcs/pitch-external-cmd-norm</input>
              <gain>1</gain>
              <clipto><min>-1</min><max>1</max></clipto>
            </pure_gain>
            <switch name="pitch actuator command">
              <default value="fcs/g-load-command"/>
              <test value="fcs/pitch-manual-command">fcs/fbw-enabled eq 0</test>
              <test logic="AND" value="fcs/pitch-external-command-clamped">
                fcs/pitch-law-mode eq 1
                fcs/fbw-enabled gt 0.5
                fcs/stovl-pos-norm le 0
                fcs/stovl-cmd-norm le 0
              </test>
            </switch>`;

  return xml
    .replace(propAnchor, propPatch)
    .replace(triggerAnchor, triggerPatch)
    .replace(switchAnchor, switchPatch);
}

const VARIANTS = [
  { id: "plant", model: "F-35B-jsbsim", manifestKey: "f-35b", xmlSuffix: "/F-35B-jsbsim.xml" },
  { id: "empirical", model: "F-35B-jsbsim-empirical", manifestKey: "f-35b-empirical-engine", xmlSuffix: "/F-35B-jsbsim-empirical.xml" },
];

const manifest = JSON.parse(
  await readFile(path.join(flyRoot, "public/jsbsim-data/manifest.json"), "utf8"),
);

async function loadVariantFiles(variant, patched = true) {
  const files = manifest.aircraft[variant.manifestKey];
  return Promise.all(
    files.map(async (file) => {
      let text = await readFile(path.join(flyRoot, "public/jsbsim-data", file), "utf8");
      if (patched && file.endsWith(variant.xmlSuffix)) {
        text = applyPitchAdapterXmlPatch(text);
      }
      return { file, text };
    }),
  );
}

async function bootVariant(variant, files, options = {}) {
  const {
    dtSec = DT,
    airspeedKts = 300,
    altFt = 10_000,
    throttleNorm = 0.55,
    pitchTrim = -0.059,
    controlLawMode = 0,
    pitchDeg = 1.92,
    phiDeg = 0,
    stovl = 0,
    internalFuelPerTankLbs = 2500, // 5000 lbs total default
    externalTanksAttached = false,
    externalFuelPerTankLbs = 0,
    fullStickRollRateDegS = 100,
  } = options;

  const sdk = await JSBSimSdk.create({
    moduleUrl: wasmModuleUrl,
    wasmUrl: wasmBinaryUrl,
    persistence: { enabled: false },
    log: { console: false },
  });

  for (const entry of files) {
    sdk.writeDataFile(entry.file, entry.text);
  }
  sdk.configurePaths({
    rootDir: "/runtime",
    aircraftPath: "aircraft",
    enginePath: "aircraft/F-35B-jsbsim/Engines",
    systemsPath: "aircraft/F-35B-jsbsim/Systems",
  });
  sdk.loadModelOrThrow(variant.model);
  sdk.setDt(dtSec);

  const initial = {
    "ic/lat-geod-deg": 35,
    "ic/long-gc-deg": -110,
    "ic/terrain-elevation-ft": -100000,
    "ic/h-sl-ft": altFt,
    "ic/psi-true-deg": 90,
    "ic/vc-kts": airspeedKts,
    "ic/theta-deg": stovl > 0 ? 0 : pitchDeg,
    "ic/gamma-deg": 0,
    "ic/alpha-deg": stovl > 0 ? 0 : pitchDeg,
    "ic/phi-deg": phiDeg,
    "gear/gear-cmd-norm": 0,
    "gear/gear-pos-norm": 0,
    "fcs/flap-cmd-norm": 0,
    "fcs/flap-pos-norm": 0,
    "fcs/stovl-cmd-norm": stovl,
    "fcs/stovl-pos-norm": stovl,
    "fcs/stovl-augmentation-inhibit": 0,
    "fcs/mixture-cmd-norm": 1,
    "fcs/pitch-trim-cmd-norm": stovl > 0 ? 0 : pitchTrim,
    "fcs/roll-trim-cmd-norm": 0,
    "fcs/throttle-cmd-norm": throttleNorm,
    "fcs/control-law-mode": controlLawMode,
    "fcs/full-stick-roll-rate-deg_sec": fullStickRollRateDegS,
    "propulsion/engine[0]/pitch-angle-rad": 0,
    "propulsion/engine[0]/yaw-angle-rad": 0,
    "stores/external-tank[0]/attached": externalTanksAttached ? 1 : 0,
    "stores/external-tank[1]/attached": externalTanksAttached ? 1 : 0,
    "propulsion/tank[0]/contents-lbs": internalFuelPerTankLbs,
    "propulsion/tank[1]/contents-lbs": internalFuelPerTankLbs,
    "propulsion/tank[2]/contents-lbs": externalTanksAttached ? externalFuelPerTankLbs : 0,
    "propulsion/tank[3]/contents-lbs": externalTanksAttached ? externalFuelPerTankLbs : 0,
  };
  if (variant.id === "empirical") {
    initial["fcs/throttle1"] = 0;
    initial["fcs/throttle2"] = 0;
    initial["fcs/throttle3"] = 0;
  }

  const applyInitial = () => {
    for (const [prop, value] of Object.entries(initial)) {
      sdk.setPropertyValue(prop, value);
    }
  };
  applyInitial();
  if (!sdk.runIc()) throw new Error(`RunIC failed for ${variant.id}`);
  sdk.setPropertyValue("propulsion/set-running", -1);
  applyInitial();
  if (!sdk.runIc()) throw new Error(`Engine RunIC failed for ${variant.id}`);
  return sdk;
}

function round(v, d = 5) {
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

function runSimulation(sdk, opts) {
  const {
    dtSec = DT,
    durationSec,
    pitchModeAt = () => "g-command",
    controlLawModeAt = () => 0,
    stovlCmdAt = () => 0,
    ownerAt = () => "pilot",
    inputKind = "analog",
    keyboardSettings = DEFAULT_KEYBOARD_SETTINGS,
    axisDeadzone = 0,
    axisDeadzoneMode = "scaled",
    elevatorAt = () => 0,
    aileronAt = () => 0,
    throttleAt = null,
    resetAtStep = null,
    genericAutoTrimEnabled = true,
  } = opts;

  let pitchState = createF35BPitchControllerState();
  let kbAxis = createKeyboardAxisState(0);
  let autoTrimState = createAutoTrimState(genericAutoTrimEnabled);
  let apState = createOurAutopilotState();
  let pitchTrim = sdk.getPropertyValue("fcs/pitch-trim-cmd-norm");

  const sampleStride = Math.max(1, Math.round(0.1 / dtSec)); // 10 Hz output traces
  const totalSteps = Math.round(durationSec / dtSec);
  const samples = [];
  let maxAbsHandoffStep = 0;
  let peakNz = -Infinity;
  let minNz = Infinity;
  let peakAlphaDeg = -Infinity;
  let minAlphaDeg = Infinity;
  let everGLimited = false;
  let everAlphaMaxLimited = false;
  let everAlphaMinLimited = false;
  let everOutputLimited = false;
  let everLowQbar = false;
  let genericTrimChangedWhileGCommand = false;

  for (let step = 0; step <= totalSteps; step++) {
    const t = step * dtSec;
    const rawElev = elevatorAt(t, step);
    const aileron = aileronAt(t, step);
    const pitchMode = pitchModeAt(t, step);
    const controlLawMode = controlLawModeAt(t, step);
    const stovlCmd = stovlCmdAt(t, step);
    const owner = ownerAt(t, step);

    sdk.setPropertyValue("fcs/control-law-mode", controlLawMode);
    sdk.setPropertyValue("fcs/stovl-cmd-norm", stovlCmd);
    if (throttleAt !== null) {
      sdk.setPropertyValue("fcs/throttle-cmd-norm", throttleAt(t, step));
    }

    let shapedElevator = rawElev;
    if (inputKind === "keyboard") {
      const rates = {
        rollRateRad: sdk.getPropertyValue("velocities/p-rad_sec"),
        pitchRateRad: sdk.getPropertyValue("velocities/q-rad_sec"),
        yawRateRad: sdk.getPropertyValue("velocities/r-rad_sec"),
      };
      kbAxis = stepKeyboardAxis("elevator", kbAxis, rawElev, dtSec, keyboardSettings, rates);
      shapedElevator = applyStickExpo(kbAxis.position, keyboardSettings.expo);
    }

    const fbwEnabled = controlLawMode !== 1;
    const stovlPosNorm = sdk.getPropertyValue("fcs/stovl-pos-norm");
    const onGround =
      sdk.getPropertyValue("gear/unit[0]/WOW") > 0.5
      || sdk.getPropertyValue("gear/unit[1]/WOW") > 0.5
      || sdk.getPropertyValue("gear/unit[2]/WOW") > 0.5;
    const nzCg = sdk.getPropertyValue("accelerations/Nz");
    const pilotG = -sdk.getPropertyValue("accelerations/n-pilot-z-norm");
    const alphaRad = sdk.getPropertyValue("aero/alpha-rad");
    const pitchRateRadS = sdk.getPropertyValue("velocities/q-rad_sec");
    const qbarPsf = sdk.getPropertyValue("aero/qbar-psf");
    const vtFps = sdk.getPropertyValue("velocities/vt-fps");
    const mach = sdk.getPropertyValue("velocities/mach");
    const weightLbs = sdk.getPropertyValue("inertia/weight-lbs");
    const flapRad = sdk.getPropertyValue("fcs/tef-pos-rad");
    const elevatorPosNorm = sdk.getPropertyValue("fcs/elevator-pos-norm");

    // Autopilot command when owner === "our-ap"
    let appliedElevatorStick = shapedElevator;
    if (owner === "our-ap") {
      const apStep = stepOurAutopilot(apState, {
        dt: dtSec,
        onGround,
        rollRad: sdk.getPropertyValue("attitude/phi-rad"),
        rollRateRad: sdk.getPropertyValue("velocities/p-rad_sec"),
        pitchRad: sdk.getPropertyValue("attitude/theta-rad"),
        pitchRateRad: pitchRateRadS,
        headingRad: sdk.getPropertyValue("attitude/psi-rad"),
        yawRateRad: sdk.getPropertyValue("velocities/r-rad_sec"),
        airspeedKts: sdk.getPropertyValue("velocities/vc-kts"),
        throttle: sdk.getPropertyValue("fcs/throttle-cmd-norm"),
        aileron,
        elevator: shapedElevator,
        rudder: 0,
        active: { roll: false, pitch: true, yaw: false, throttle: false },
        throttleMode: "hold",
        stickOverride: 0.15,
      });
      apState = apStep.state;
      if (apStep.commands.elevator !== null) {
        appliedElevatorStick = apStep.commands.elevator;
      }
    } else {
      apState = createOurAutopilotState();
    }

    const pitchOut = stepF35BPitchController(pitchState, {
      dtSec,
      pitchMode,
      fbwEnabled,
      owner,
      onGround,
      stovlPosNorm,
      stovlCmdNorm: stovlCmd,
      elevatorAxis: shapedElevator,
      axisDeadzone,
      axisDeadzoneMode,
      nzCg,
      pilotG,
      alphaRad,
      pitchRateRadS,
      qbarPsf,
      vtFps,
      mach,
      weightLbs,
      flapRad,
      elevatorPosNorm,
      reset: resetAtStep !== null && step === resetAtStep,
    });
    pitchState = pitchOut.state;

    if (pitchOut.telemetry.handoffOccurred && pitchOut.useExternalCommand) {
      maxAbsHandoffStep = Math.max(
        maxAbsHandoffStep,
        Math.abs(pitchOut.elevatorCmdNorm - elevatorPosNorm),
      );
    }

    // Single pitch trim ownership: generic stepPitchAutoTrim MUST stand down when pitchOut.ownsPitchTrim is true.
    const trimBefore = pitchTrim;
    if (pitchOut.ownsPitchTrim) {
      if (autoTrimState.trim !== null) autoTrimState = createAutoTrimState(autoTrimState.enabled);
    } else if (owner === "pilot") {
      const pitched = stepPitchAutoTrim(
        autoTrimState,
        {
          dt: dtSec,
          pitchAccelRad: sdk.getPropertyValue("accelerations/qdot-rad_sec2"),
          pitchRateRad: pitchRateRadS,
          elevator: appliedElevatorStick,
          pitchTrim,
          qbarPsf,
          vtFps,
          onGround,
        },
        DEFAULT_AUTO_TRIM_TUNING,
      );
      autoTrimState = pitched.state;
      pitchTrim = pitched.pitchTrim;
    }
    if (pitchOut.ownsPitchTrim && pitchTrim !== trimBefore) {
      genericTrimChangedWhileGCommand = true;
    }

    sdk.setPropertyValue("fcs/pitch-law-mode", pitchOut.useExternalCommand ? 1 : 0);
    sdk.setPropertyValue("fcs/pitch-external-cmd-norm", pitchOut.elevatorCmdNorm);
    sdk.setPropertyValue("fcs/elevator-cmd-norm", appliedElevatorStick);
    sdk.setPropertyValue("fcs/pitch-trim-cmd-norm", pitchTrim);
    sdk.setPropertyValue("fcs/aileron-cmd-norm", aileron);

    const alphaDeg = alphaRad * RAD_TO_DEG;
    if (nzCg > peakNz) peakNz = nzCg;
    if (nzCg < minNz) minNz = nzCg;
    if (alphaDeg > peakAlphaDeg) peakAlphaDeg = alphaDeg;
    if (alphaDeg < minAlphaDeg) minAlphaDeg = alphaDeg;
    everGLimited ||= pitchOut.telemetry.saturation.gLimited;
    everAlphaMaxLimited ||= pitchOut.telemetry.saturation.alphaMaxLimited;
    everAlphaMinLimited ||= pitchOut.telemetry.saturation.alphaMinLimited;
    everOutputLimited ||= pitchOut.telemetry.saturation.outputLimited;
    everLowQbar ||= pitchOut.telemetry.saturation.lowQbar;

    if (step % sampleStride === 0) {
      samples.push({
        t: round(t, 4),
        rawAxis: round(rawElev, 4),
        effectiveAxis: round(pitchOut.telemetry.effectiveAxis, 5),
        requestedG: round(pitchOut.telemetry.requestedG, 4),
        limitedG: round(pitchOut.telemetry.limitedG, 4),
        measuredG: round(nzCg, 4),
        pilotG: round(pilotG, 4),
        targetAlphaDeg: round(pitchOut.telemetry.targetAlphaRad * RAD_TO_DEG, 4),
        actualAlphaDeg: round(alphaDeg, 4),
        trimAlphaDeg: round(pitchOut.telemetry.trimAlphaRad * RAD_TO_DEG, 4),
        elevatorCmdNorm: round(pitchOut.elevatorCmdNorm, 5),
        actualElevatorNorm: round(elevatorPosNorm, 5),
        actualElevatorRad: round(sdk.getPropertyValue("fcs/elevator-pos-rad"), 5),
        qDegS: round(pitchRateRadS * RAD_TO_DEG, 4),
        thetaDeg: round(sdk.getPropertyValue("attitude/theta-deg"), 4),
        phiDeg: round(sdk.getPropertyValue("attitude/phi-deg"), 4),
        altFt: round(sdk.getPropertyValue("position/h-sl-ft"), 1),
        vcKts: round(sdk.getPropertyValue("velocities/vc-kts"), 2),
        qbarPsf: round(qbarPsf, 2),
        weightLbs: round(weightLbs, 1),
        qbarAuthority: round(pitchOut.telemetry.qbarAuthority, 4),
        stovlPosNorm: round(stovlPosNorm, 4),
        active: pitchOut.telemetry.active,
        inactiveReason: pitchOut.telemetry.inactiveReason,
        ownsPitchTrim: pitchOut.ownsPitchTrim,
        pitchTrimCmdNorm: round(pitchTrim, 5),
        saturation: pitchOut.telemetry.saturation,
      });
    }

    if (step < totalSteps && !sdk.run()) {
      throw new Error(`JSBSim run() failed at step ${step} (t=${t.toFixed(3)}s)`);
    }
  }

  return {
    samples,
    metrics: {
      peakNz: round(peakNz, 4),
      minNz: round(minNz, 4),
      peakAlphaDeg: round(peakAlphaDeg, 3),
      minAlphaDeg: round(minAlphaDeg, 3),
      maxAbsHandoffStep: round(maxAbsHandoffStep, 5),
      everGLimited,
      everAlphaMaxLimited,
      everAlphaMinLimited,
      everOutputLimited,
      everLowQbar,
      genericTrimChangedWhileGCommand,
      final: samples[samples.length - 1],
    },
  };
}

function settledErrorAfter(samples, releaseTimeSec, windowSec = 3.0, targetG = 1.0) {
  const atWindow = samples.find((s) => s.t >= releaseTimeSec + windowSec - 1e-6);
  const afterWindow = samples.filter((s) => s.t >= releaseTimeSec + windowSec - 1e-6);
  const maxErrAfter = Math.max(...afterWindow.map((s) => Math.abs(s.measuredG - targetG)));
  // First time after release where measuredG stays within ±0.1 g through the end
  let settleTimeSec = null;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].t < releaseTimeSec) continue;
    const allWithin = samples.slice(i).every((s) => Math.abs(s.measuredG - targetG) <= 0.1);
    if (allWithin) {
      settleTimeSec = round(samples[i].t - releaseTimeSec, 3);
      break;
    }
  }
  return {
    gAtWindow: atWindow ? atWindow.measuredG : null,
    errAtWindow: atWindow ? round(Math.abs(atWindow.measuredG - targetG), 4) : null,
    maxErrAfterWindow: round(maxErrAfter, 4),
    settleTimeTo01GSec: settleTimeSec,
  };
}

const legacyBaseline = JSON.parse(
  await readFile(path.join(outDir, "legacy-traces.json"), "utf8"),
);

const results = {
  recordedAt: new Date().toISOString(),
  physicsHz: 120,
  dtSec: DT,
  checks: [],
  variants: {},
};

function recordCheck(name, passed, detail) {
  results.checks.push({ name, passed, detail });
  const mark = passed ? "PASS" : "FAIL";
  console.log(`[${mark}] ${name}`, JSON.stringify(detail));
}

for (const variant of VARIANTS) {
  console.log(`\n==================== VARIANT: ${variant.id} (${variant.model}) ====================`);
  const patchedFiles = await loadVariantFiles(variant, true);
  const variantTraces = {};

  // 1. Legacy compatibility check: patched XML in Legacy mode must match unpatched native trace bit-for-bit!
  {
    const sdk = await bootVariant(variant, patchedFiles, {
      airspeedKts: 300,
      altFt: 10_000,
      throttleNorm: 0.65,
      controlLawMode: 0,
    });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 8,
        pitchModeAt: () => "legacy",
        inputKind: "keyboard",
        keyboardSettings: DEFAULT_KEYBOARD_SETTINGS,
        elevatorAt: (t) => (t >= 1 && t < 3 ? -1 : 0),
        genericAutoTrimEnabled: true,
      });
      const baseline = legacyBaseline.variants[variant.id].scenarios["pull-hold-release-keyboard-smooth"].samples;
      let maxNzDiff = 0;
      let maxElevDiff = 0;
      for (let i = 0; i < Math.min(sim.samples.length, baseline.length); i++) {
        maxNzDiff = Math.max(maxNzDiff, Math.abs(sim.samples[i].measuredG - baseline[i].nzCg));
        maxElevDiff = Math.max(maxElevDiff, Math.abs(sim.samples[i].actualElevatorNorm - baseline[i].elevatorPosNorm));
      }
      variantTraces["legacy-compat-pull-keyboard"] = sim;
      recordCheck(`${variant.id}/legacy-replay-exact-parity`, maxNzDiff < 1e-4 && maxElevDiff < 1e-4, {
        maxNzDiff: round(maxNzDiff, 6),
        maxElevDiff: round(maxElevDiff, 6),
      });
    } finally {
      sdk.destroy();
    }
  }

  // 2. Direct / Manual check: even with pitchMode="g-command", Manual mode bypasses G-command completely and matches unpatched Manual trace!
  {
    const sdk = await bootVariant(variant, patchedFiles, {
      airspeedKts: 300,
      altFt: 10_000,
      throttleNorm: 0.48,
      controlLawMode: 1,
    });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 6,
        pitchModeAt: () => "g-command",
        controlLawModeAt: () => 1,
        inputKind: "analog",
        elevatorAt: (t) => (t >= 1 && t < 2 ? -0.25 : t >= 3 && t < 4 ? 0.25 : 0),
        genericAutoTrimEnabled: false,
      });
      const baseline = legacyBaseline.variants[variant.id].scenarios["manual-direct-pull-push"].samples;
      let maxNzDiff = 0;
      let maxElevDiff = 0;
      for (let i = 0; i < Math.min(sim.samples.length, baseline.length); i++) {
        maxNzDiff = Math.max(maxNzDiff, Math.abs(sim.samples[i].measuredG - baseline[i].nzCg));
        maxElevDiff = Math.max(maxElevDiff, Math.abs(sim.samples[i].actualElevatorNorm - baseline[i].elevatorPosNorm));
      }
      const allBypassed = sim.samples.every((s) => !s.active && s.inactiveReason === "manual-mode");
      variantTraces["manual-direct-bypass"] = sim;
      recordCheck(`${variant.id}/manual-direct-exact-parity`, allBypassed && maxNzDiff < 1e-4 && maxElevDiff < 1e-4, {
        allBypassed,
        maxNzDiff: round(maxNzDiff, 6),
        maxElevDiff: round(maxElevDiff, 6),
      });
    } finally {
      sdk.destroy();
    }
  }

  // 3. Pull, hold, release (300 kt, 10k ft, spring axis -0.5 -> +4.0 g pull)
  {
    const sdk = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.72 });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 9,
        elevatorAt: (t) => (t >= 1.5 && t < 4.0 ? -0.5 : 0),
      });
      const holdSamples = sim.samples.filter((s) => s.t >= 2.8 && s.t <= 3.9);
      const holdMeanG = holdSamples.reduce((acc, s) => acc + s.measuredG, 0) / holdSamples.length;
      const holdMaxErr = Math.max(...holdSamples.map((s) => Math.abs(s.measuredG - s.limitedG)));
      const release = settledErrorAfter(sim.samples, 4.0, 3.0, 1.0);
      variantTraces["pull-hold-release-300kt"] = sim;
      recordCheck(
        `${variant.id}/pull-hold-release-300kt`,
        Math.abs(holdMeanG - 4.0) < 0.25 && release.maxErrAfterWindow <= 0.1 && !sim.metrics.genericTrimChangedWhileGCommand,
        { holdMeanG: round(holdMeanG, 3), holdMaxErr: round(holdMaxErr, 3), ...release },
      );
    } finally {
      sdk.destroy();
    }
  }

  // 4. Push, hold, release (300 kt, 10k ft, spring axis +0.5 -> -1.0 g push)
  {
    const sdk = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.52 });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 8,
        elevatorAt: (t) => (t >= 1.5 && t < 3.0 ? 0.5 : 0),
      });
      const holdSamples = sim.samples.filter((s) => s.t >= 2.4 && s.t <= 2.95);
      const holdMeanG = holdSamples.reduce((acc, s) => acc + s.measuredG, 0) / holdSamples.length;
      const release = settledErrorAfter(sim.samples, 3.0, 3.0, 1.0);
      variantTraces["push-hold-release-300kt"] = sim;
      recordCheck(
        `${variant.id}/push-hold-release-300kt`,
        holdMeanG < -0.7 && holdMeanG > -1.3 && release.maxErrAfterWindow <= 0.1,
        { holdMeanG: round(holdMeanG, 3), minNz: sim.metrics.minNz, ...release },
      );
    } finally {
      sdk.destroy();
    }
  }

  // 5a. Unreachable positive-G pull: full pull (-1.0 -> +7.0 g requested) at 180 kt where AoA limits max G
  {
    const sdk = await bootVariant(variant, patchedFiles, {
      airspeedKts: 180,
      altFt: 10_000,
      throttleNorm: 0.9,
      pitchDeg: 5.5,
    });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 9,
        elevatorAt: (t) => (t >= 1.5 && t < 3.5 ? -1.0 : 0),
      });
      const release = settledErrorAfter(sim.samples, 3.5, 3.0, 1.0);
      variantTraces["unreachable-pull-180kt"] = sim;
      recordCheck(
        `${variant.id}/unreachable-pull-180kt`,
        sim.metrics.everGLimited && sim.metrics.peakAlphaDeg < 27 && release.maxErrAfterWindow <= 0.1,
        {
          everGLimited: sim.metrics.everGLimited,
          peakNz: sim.metrics.peakNz,
          peakAlphaDeg: sim.metrics.peakAlphaDeg,
          ...release,
        },
      );
    } finally {
      sdk.destroy();
    }
  }

  // 5b. Unreachable negative-G push: full push (+1.0 -> -3.0 g requested) at 180 kt where alphaMin (-10°) limits min G
  {
    const sdk = await bootVariant(variant, patchedFiles, {
      airspeedKts: 180,
      altFt: 10_000,
      throttleNorm: 0.65,
      pitchDeg: 5.5,
    });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 9,
        elevatorAt: (t) => (t >= 1.5 && t < 3.0 ? 1.0 : 0),
      });
      const release = settledErrorAfter(sim.samples, 3.0, 3.0, 1.0);
      variantTraces["unreachable-push-180kt"] = sim;
      recordCheck(
        `${variant.id}/unreachable-push-180kt`,
        sim.metrics.everGLimited && sim.metrics.minAlphaDeg > -13 && release.maxErrAfterWindow <= 0.1,
        {
          everGLimited: sim.metrics.everGLimited,
          minNz: sim.metrics.minNz,
          minAlphaDeg: sim.metrics.minAlphaDeg,
          ...release,
        },
      );
    } finally {
      sdk.destroy();
    }
  }

  // 6. Multiple speeds: 200 kt, 450 kt, 600 kt (pull -0.333 -> +3.0 g, release -> +1.0 g within ±0.1 g in 3 s)
  for (const [speedKts, throttleNorm, pitchDeg] of [
    [200, 0.7, 4.5],
    [450, 0.72, 0.9],
    [600, 0.95, 0.5],
  ]) {
    const sdk = await bootVariant(variant, patchedFiles, {
      airspeedKts: speedKts,
      altFt: 10_000,
      throttleNorm,
      pitchDeg,
    });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 8,
        elevatorAt: (t) => (t >= 1.5 && t < 3.5 ? -0.333333 : 0),
      });
      const release = settledErrorAfter(sim.samples, 3.5, 3.0, 1.0);
      variantTraces[`speed-${speedKts}kt`] = sim;
      recordCheck(
        `${variant.id}/speed-${speedKts}kt-pull-release`,
        release.maxErrAfterWindow <= 0.1 && sim.metrics.peakNz > 2.3,
        { peakNz: sim.metrics.peakNz, ...release },
      );
    } finally {
      sdk.destroy();
    }
  }

  // 7. Multiple weights: light clean (~34,000 lb) and heavy (~50,000 lb with full internal + external fuel)
  for (const [label, weightOpts] of [
    ["light-34klb", { internalFuelPerTankLbs: 1000, externalTanksAttached: false, externalFuelPerTankLbs: 0, pitchDeg: 1.7 }],
    ["heavy-50klb", { internalFuelPerTankLbs: 6500, externalTanksAttached: true, externalFuelPerTankLbs: 2200, pitchDeg: 2.9 }],
  ]) {
    const sdk = await bootVariant(variant, patchedFiles, {
      airspeedKts: 300,
      altFt: 10_000,
      throttleNorm: 0.72,
      ...weightOpts,
    });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 8,
        elevatorAt: (t) => (t >= 1.5 && t < 3.5 ? -0.333333 : 0),
      });
      const release = settledErrorAfter(sim.samples, 3.5, 3.0, 1.0);
      variantTraces[`weight-${label}`] = sim;
      recordCheck(
        `${variant.id}/weight-${label}-pull-release`,
        release.maxErrAfterWindow <= 0.1 && sim.metrics.peakNz > 2.5,
        { weightLbs: sim.samples[0].weightLbs, peakNz: sim.metrics.peakNz, ...release },
      );
    } finally {
      sdk.destroy();
    }
  }

  // 8. Banked release (60° bank): unloads to +1.0 g within ±0.1 g, does NOT implicitly level wings or capture altitude!
  {
    const sdk = await bootVariant(variant, patchedFiles, {
      airspeedKts: 320,
      altFt: 10_000,
      throttleNorm: 0.75,
      phiDeg: 60,
    });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 10,
        // Pull 2 g to hold level turn briefly, then release pitch stick to 0 while staying banked at 60°
        elevatorAt: (t) => (t >= 0.5 && t < 2.5 ? -(1 / 6) : 0),
      });
      const release = settledErrorAfter(sim.samples, 2.5, 3.0, 1.0);
      const bankAtRelease = sim.samples.find((s) => s.t >= 2.5).phiDeg;
      const bankAtEnd = sim.metrics.final.phiDeg;
      const altAtRelease = sim.samples.find((s) => s.t >= 2.5).altFt;
      const altAtEnd = sim.metrics.final.altFt;
      variantTraces["banked-60deg-release"] = sim;
      recordCheck(
        `${variant.id}/banked-60deg-release-1g-no-winglevel-no-altcap`,
        release.maxErrAfterWindow <= 0.1 && bankAtEnd > 45 && altAtEnd < altAtRelease - 80,
        {
          bankAtRelease,
          bankAtEnd,
          altDropFt: round(altAtRelease - altAtEnd, 1),
          ...release,
        },
      );
    } finally {
      sdk.destroy();
    }
  }

  // 9. Keyboard shaping (smooth + rate) and spring-centered analog deadzone
  {
    const sdkKb = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.65 });
    try {
      const sim = runSimulation(sdkKb, {
        durationSec: 8,
        inputKind: "keyboard",
        keyboardSettings: DEFAULT_KEYBOARD_SETTINGS,
        elevatorAt: (t) => (t >= 1.5 && t < 3.0 ? -1 : 0),
      });
      const release = settledErrorAfter(sim.samples, 3.0, 3.0, 1.0);
      variantTraces["keyboard-smooth-pull-release"] = sim;
      recordCheck(
        `${variant.id}/keyboard-smooth-pull-release`,
        release.maxErrAfterWindow <= 0.1 && sim.metrics.peakNz > 3.5,
        { peakNz: sim.metrics.peakNz, ...release },
      );
    } finally {
      sdkKb.destroy();
    }

    const sdkKbRate = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.65 });
    try {
      const sim = runSimulation(sdkKbRate, {
        durationSec: 8,
        inputKind: "keyboard",
        keyboardSettings: { ...DEFAULT_KEYBOARD_SETTINGS, mode: "rate" },
        // Hold pull for 1.0 s (ramps to full pull in rate mode), then release so rate mode auto-centers to 0
        elevatorAt: (t) => (t >= 1.5 && t < 2.5 ? -1 : 0),
      });
      const release = settledErrorAfter(sim.samples, 2.5, 3.0, 1.0);
      variantTraces["keyboard-rate-pull-release"] = sim;
      recordCheck(
        `${variant.id}/keyboard-rate-pull-release`,
        sim.metrics.peakNz > 3.0 && release.maxErrAfterWindow <= 0.1,
        { peakNz: sim.metrics.peakNz, finalAxis: sim.metrics.final.effectiveAxis, ...release },
      );
    } finally {
      sdkKbRate.destroy();
    }

    const sdkSpring = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.65 });
    try {
      const sim = runSimulation(sdkSpring, {
        durationSec: 8,
        inputKind: "analog",
        axisDeadzone: 0.08,
        axisDeadzoneMode: "scaled",
        // Small resting jitter inside deadzone (±0.05) -> must request exact 1.0 g; pull -0.54 -> release to +0.04 jitter
        elevatorAt: (t) => (t < 1.5 ? 0.05 : t < 3.5 ? -0.54 : 0.04),
      });
      const deadzoneSamples = sim.samples.filter((s) => s.t < 1.5 || s.t >= 3.5);
      const exactOneGInDeadzone = deadzoneSamples.every((s) => s.requestedG === 1 && s.effectiveAxis === 0);
      const release = settledErrorAfter(sim.samples, 3.5, 3.0, 1.0);
      variantTraces["spring-axis-deadzone-pull-release"] = sim;
      recordCheck(
        `${variant.id}/spring-axis-deadzone-pull-release`,
        exactOneGInDeadzone && release.maxErrAfterWindow <= 0.1,
        { exactOneGInDeadzone, peakNz: sim.metrics.peakNz, ...release },
      );
    } finally {
      sdkSpring.destroy();
    }
  }

  // 10. Ownership transitions: Pilot(G-cmd) -> AP(our-ap) -> Pilot(G-cmd), Manual -> FBW, and mid-maneuver Reset
  {
    const sdk = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.6 });
    try {
      const sim = runSimulation(sdk, {
        durationSec: 10,
        ownerAt: (t) => (t >= 2.0 && t < 5.0 ? "our-ap" : "pilot"),
        elevatorAt: (t) => (t >= 0.8 && t < 1.8 ? -0.25 : 0),
      });
      const apSamples = sim.samples.filter((s) => s.t >= 2.1 && s.t <= 4.9);
      const apBypassed = apSamples.every((s) => !s.active && s.inactiveReason === "autopilot");
      const release = settledErrorAfter(sim.samples, 5.0, 3.0, 1.0);
      variantTraces["ownership-pilot-ap-pilot"] = sim;
      recordCheck(
        `${variant.id}/ownership-pilot-ap-pilot-bumpless`,
        apBypassed && sim.metrics.maxAbsHandoffStep < 0.05 && release.maxErrAfterWindow <= 0.1,
        { apBypassed, maxAbsHandoffStep: sim.metrics.maxAbsHandoffStep, ...release },
      );
    } finally {
      sdk.destroy();
    }

    const sdkMode = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.6 });
    try {
      const sim = runSimulation(sdkMode, {
        durationSec: 9,
        controlLawModeAt: (t) => (t >= 2.0 && t < 4.0 ? 1 : 0), // Manual from 2..4 s
        elevatorAt: (t) => (t >= 2.5 && t < 3.5 ? -0.2 : 0),
      });
      const release = settledErrorAfter(sim.samples, 4.0, 3.0, 1.0);
      variantTraces["mode-fbw-manual-fbw"] = sim;
      recordCheck(
        `${variant.id}/mode-fbw-manual-fbw-bumpless`,
        sim.metrics.maxAbsHandoffStep < 0.05 && release.maxErrAfterWindow <= 0.1,
        { maxAbsHandoffStep: sim.metrics.maxAbsHandoffStep, ...release },
      );
    } finally {
      sdkMode.destroy();
    }

    const sdkReset = await bootVariant(variant, patchedFiles, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.68 });
    try {
      const sim = runSimulation(sdkReset, {
        durationSec: 8,
        elevatorAt: (t) => (t >= 1.0 && t < 3.0 ? -0.5 : 0),
        resetAtStep: Math.round(3.0 / DT),
      });
      const release = settledErrorAfter(sim.samples, 3.0, 3.0, 1.0);
      variantTraces["explicit-reset-mid-pull"] = sim;
      recordCheck(
        `${variant.id}/explicit-reset-mid-pull-bumpless`,
        sim.metrics.maxAbsHandoffStep < 0.05 && release.maxErrAfterWindow <= 0.1,
        { maxAbsHandoffStep: sim.metrics.maxAbsHandoffStep, ...release },
      );
    } finally {
      sdkReset.destroy();
    }
  }

  // 11. STOVL regression & transition check (with patched XML!)
  {
    // (a) Full conversion from 60 kt without pitch departure, with G-command requested (must bypass cleanly!)
    const sdkConv = await bootVariant(variant, patchedFiles, {
      airspeedKts: 60,
      altFt: 5000,
      throttleNorm: 0.98,
      stovl: 0,
      pitchDeg: 0,
    });
    try {
      const sim = runSimulation(sdkConv, {
        durationSec: 8,
        stovlCmdAt: () => 1,
        genericAutoTrimEnabled: false,
      });
      const maxAbsThetaDeg = Math.max(...sim.samples.map((s) => Math.abs(s.thetaDeg)));
      const allStovlBypassed = sim.samples.every((s) => !s.active && s.inactiveReason === "stovl");
      const finalStovlPos = sdkConv.getPropertyValue("fcs/stovl-pos-norm");
      variantTraces["stovl-conversion-60kt"] = sim;
      recordCheck(
        `${variant.id}/stovl-conversion-60kt-bypass-no-departure`,
        allStovlBypassed && finalStovlPos === 1 && maxAbsThetaDeg < 12,
        { allStovlBypassed, finalStovlPos, maxAbsThetaDeg: round(maxAbsThetaDeg, 3) },
      );
    } finally {
      sdkConv.destroy();
    }

    // (b) Hover pitch pulse recovery at conversion = 1
    const sdkHover = await bootVariant(variant, patchedFiles, {
      airspeedKts: 0,
      altFt: 1000,
      throttleNorm: 0.98,
      stovl: 1,
      pitchDeg: 0,
    });
    try {
      const sim = runSimulation(sdkHover, {
        durationSec: 8,
        stovlCmdAt: () => 1,
        elevatorAt: (t) => (t >= 1.0 && t < 2.0 ? 0.3 : 0),
        genericAutoTrimEnabled: false,
      });
      const maxAbsThetaDeg = Math.max(...sim.samples.map((s) => Math.abs(s.thetaDeg)));
      const finalQDegS = Math.abs(sim.metrics.final.qDegS);
      variantTraces["stovl-hover-pitch-pulse"] = sim;
      recordCheck(
        `${variant.id}/stovl-hover-pitch-pulse-recovery`,
        maxAbsThetaDeg < 15 && finalQDegS < 2.0,
        { maxAbsThetaDeg: round(maxAbsThetaDeg, 3), finalQDegS: round(finalQDegS, 3) },
      );
    } finally {
      sdkHover.destroy();
    }

    // (c) Conventional -> STOVL partial conversion -> Conventional round-trip transition
    const sdkRt = await bootVariant(variant, patchedFiles, {
      airspeedKts: 200,
      altFt: 5000,
      throttleNorm: 0.75,
      stovl: 0,
      pitchDeg: 4.0,
    });
    try {
      const sim = runSimulation(sdkRt, {
        durationSec: 12,
        stovlCmdAt: (t) => (t >= 1.5 && t < 3.0 ? 0.4 : 0),
        genericAutoTrimEnabled: false,
      });
      const stovlPhase = sim.samples.filter((s) => s.t >= 1.6 && s.t <= 2.9);
      const bypassedDuringStovl = stovlPhase.every((s) => !s.active && s.inactiveReason === "stovl");
      const reengageSample = sim.samples.find((s) => s.t > 3.0 && s.active);
      const reengageTime = reengageSample ? reengageSample.t : 99;
      const post = reengageSample ? settledErrorAfter(sim.samples, reengageTime, 3.0, 1.0) : null;
      variantTraces["stovl-roundtrip-conv-stovl-conv"] = sim;
      recordCheck(
        `${variant.id}/stovl-roundtrip-conv-stovl-conv`,
        bypassedDuringStovl && reengageSample !== undefined && sim.metrics.maxAbsHandoffStep < 0.05 && post.maxErrAfterWindow <= 0.1,
        {
          bypassedDuringStovl,
          reengageTime,
          maxAbsHandoffStep: sim.metrics.maxAbsHandoffStep,
          ...(post ?? {}),
        },
      );
    } finally {
      sdkRt.destroy();
    }
  }

  // 12. Low dynamic pressure airborne check (110 kt / qbar ~ 41 psf, decelerating idle -> lowQbar fade)
  {
    const sdkLowQ = await bootVariant(variant, patchedFiles, {
      airspeedKts: 110,
      altFt: 10_000,
      throttleNorm: 0.1,
      pitchDeg: 10,
    });
    try {
      const sim = runSimulation(sdkLowQ, {
        durationSec: 5,
        elevatorAt: () => 0,
      });
      const allFinite = sim.samples.every(
        (s) => Number.isFinite(s.measuredG) && Number.isFinite(s.elevatorCmdNorm) && Math.abs(s.elevatorCmdNorm) <= 1,
      );
      const minQbar = Math.min(...sim.samples.map((s) => s.qbarPsf));
      variantTraces["low-qbar-airborne"] = sim;
      recordCheck(
        `${variant.id}/low-qbar-authority-fade-bounded`,
        allFinite && sim.metrics.everLowQbar,
        { allFinite, everLowQbar: sim.metrics.everLowQbar, minQbar: round(minQbar, 2) },
      );
    } finally {
      sdkLowQ.destroy();
    }
  }

  // 13. 60 Hz step-rate parity check (matches fly's default fixed-step JSBSim cadence)
  {
    const dt60 = 1 / 60;
    const sdk60 = await bootVariant(variant, patchedFiles, {
      dtSec: dt60,
      airspeedKts: 300,
      altFt: 10_000,
      throttleNorm: 0.72,
    });
    try {
      const sim = runSimulation(sdk60, {
        dtSec: dt60,
        durationSec: 9,
        elevatorAt: (t) => (t >= 1.5 && t < 4.0 ? -0.5 : 0),
      });
      const release = settledErrorAfter(sim.samples, 4.0, 3.0, 1.0);
      variantTraces["step-rate-60hz-pull-release"] = sim;
      recordCheck(
        `${variant.id}/step-rate-60hz-pull-release`,
        sim.metrics.peakNz > 3.6 && release.maxErrAfterWindow <= 0.1,
        { peakNz: sim.metrics.peakNz, ...release },
      );
    } finally {
      sdk60.destroy();
    }
  }

  results.variants[variant.id] = {
    model: variant.model,
    traces: variantTraces,
  };
}

const outPath = path.join(outDir, "g-command-verification-traces.json");
await writeFile(outPath, JSON.stringify(results, null, 2));

const passed = results.checks.filter((c) => c.passed).length;
const failed = results.checks.filter((c) => !c.passed).length;
console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${results.checks.length})`);
console.log(`Traces written to: ${outPath}`);
if (failed > 0) process.exitCode = 1;
