// Records deterministic Legacy F-35B pitch replay traces from BOTH native variants
// (coupled plant and empirical tables) with existing keyboard shaping and pitch auto-trim.
// Runs against the real installed JSBSim WASM SDK without modifying any tracked aircraft XML.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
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

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const f35bRoot = path.resolve(scriptDir, "../../..");
const flyRoot = path.resolve(f35bRoot, "../fly");
const outDir = path.join(f35bRoot, "build/f35b-g-command-pitch");
await mkdir(outDir, { recursive: true });

// Existing defaults from controls/src/settings.ts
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

const DT = 1 / 120;
const RAD_TO_DEG = 180 / Math.PI;
const SAMPLE_STRIDE = 12; // 10 Hz trace output from 120 Hz physics

const VARIANTS = [
  { id: "plant", model: "F-35B-jsbsim", manifestKey: "f-35b" },
  { id: "empirical", model: "F-35B-jsbsim-empirical", manifestKey: "f-35b-empirical-engine" },
];

const manifest = JSON.parse(
  await readFile(path.join(flyRoot, "public/jsbsim-data/manifest.json"), "utf8"),
);

async function loadVariantFiles(manifestKey) {
  const files = manifest.aircraft[manifestKey];
  if (!files) throw new Error(`Missing manifest key: ${manifestKey}`);
  const entries = await Promise.all(
    files.map(async (file) => {
      const text = await readFile(path.join(flyRoot, "public/jsbsim-data", file), "utf8");
      const sha256 = createHash("sha256").update(text).digest("hex");
      return { file, text, sha256 };
    }),
  );
  return entries;
}

async function bootVariant(variant, files, options = {}) {
  const {
    airspeedKts = 300,
    altFt = 10_000,
    throttleNorm = 0.48,
    pitchTrim = -0.059,
    controlLawMode = 0, // 0=auto(FBW), 1=manual, 2=fbw
    pitchDeg = 1.92,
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
  sdk.setDt(DT);

  const initial = {
    "ic/lat-geod-deg": 35,
    "ic/long-gc-deg": -110,
    "ic/terrain-elevation-ft": -100000,
    "ic/h-sl-ft": altFt,
    "ic/psi-true-deg": 90,
    "ic/vc-kts": airspeedKts,
    "ic/theta-deg": pitchDeg,
    "ic/gamma-deg": 0,
    "ic/alpha-deg": pitchDeg,
    "ic/phi-deg": 0,
    "gear/gear-cmd-norm": 0,
    "gear/gear-pos-norm": 0,
    "fcs/flap-cmd-norm": 0,
    "fcs/flap-pos-norm": 0,
    "fcs/stovl-cmd-norm": 0,
    "fcs/stovl-pos-norm": 0,
    "fcs/stovl-augmentation-inhibit": 0,
    "fcs/mixture-cmd-norm": 1,
    "fcs/pitch-trim-cmd-norm": pitchTrim,
    "fcs/roll-trim-cmd-norm": 0,
    "fcs/throttle-cmd-norm": throttleNorm,
    "fcs/control-law-mode": controlLawMode,
    "propulsion/engine[0]/pitch-angle-rad": 0,
    "propulsion/engine[0]/yaw-angle-rad": 0,
    "stores/external-tank[0]/attached": 0,
    "stores/external-tank[1]/attached": 0,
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

const SCENARIOS = [
  {
    id: "neutral-autotrim-on",
    description: "300 kt / 10,000 ft centered stick, Legacy FBW, autoTrim ON",
    durationSec: 8,
    airspeedKts: 300,
    altFt: 10_000,
    throttleNorm: 0.48,
    autoTrim: true,
    controlLawMode: 0,
    inputKind: "keyboard",
    keyboardSettings: DEFAULT_KEYBOARD_SETTINGS,
    directionAt: () => 0,
  },
  {
    id: "neutral-autotrim-off",
    description: "300 kt / 10,000 ft centered stick, Legacy FBW, autoTrim OFF",
    durationSec: 8,
    airspeedKts: 300,
    altFt: 10_000,
    throttleNorm: 0.48,
    autoTrim: false,
    controlLawMode: 0,
    inputKind: "keyboard",
    keyboardSettings: DEFAULT_KEYBOARD_SETTINGS,
    directionAt: () => 0,
  },
  {
    id: "pull-hold-release-keyboard-smooth",
    description: "300 kt / 10,000 ft pull (-1 key) 1..3 s, release 3..8 s, smooth keyboard + autoTrim ON",
    durationSec: 8,
    airspeedKts: 300,
    altFt: 10_000,
    throttleNorm: 0.65,
    autoTrim: true,
    controlLawMode: 0,
    inputKind: "keyboard",
    keyboardSettings: DEFAULT_KEYBOARD_SETTINGS,
    directionAt: (t) => (t >= 1 && t < 3 ? -1 : 0),
  },
  {
    id: "push-hold-release-keyboard-smooth",
    description: "300 kt / 10,000 ft push (+1 key) 1..2.5 s, release 2.5..8 s, smooth keyboard + autoTrim ON",
    durationSec: 8,
    airspeedKts: 300,
    altFt: 10_000,
    throttleNorm: 0.48,
    autoTrim: true,
    controlLawMode: 0,
    inputKind: "keyboard",
    keyboardSettings: DEFAULT_KEYBOARD_SETTINGS,
    directionAt: (t) => (t >= 1 && t < 2.5 ? 1 : 0),
  },
  {
    id: "pull-hold-release-keyboard-rate",
    description: "300 kt / 10,000 ft pull (-1 key) 1..2.2 s, release 2.2..8 s, rate keyboard + autoTrim OFF",
    durationSec: 8,
    airspeedKts: 300,
    altFt: 10_000,
    throttleNorm: 0.65,
    autoTrim: false,
    controlLawMode: 0,
    inputKind: "keyboard",
    keyboardSettings: { ...DEFAULT_KEYBOARD_SETTINGS, mode: "rate" },
    directionAt: (t) => (t >= 1 && t < 2.2 ? -1 : 0),
  },
  {
    id: "pull-hold-release-spring-axis",
    description: "300 kt / 10,000 ft spring axis (-0.5) 1..3 s, release 3..8 s, autoTrim OFF",
    durationSec: 8,
    airspeedKts: 300,
    altFt: 10_000,
    throttleNorm: 0.65,
    autoTrim: false,
    controlLawMode: 0,
    inputKind: "analog",
    directionAt: (t) => (t >= 1 && t < 3 ? -0.5 : 0),
  },
  {
    id: "manual-direct-pull-push",
    description: "300 kt / 10,000 ft Manual (control-law-mode=1), pull (-0.25) 1..2 s, push (+0.25) 3..4 s, autoTrim OFF",
    durationSec: 6,
    airspeedKts: 300,
    altFt: 10_000,
    throttleNorm: 0.48,
    autoTrim: false,
    controlLawMode: 1,
    inputKind: "analog",
    directionAt: (t) => (t >= 1 && t < 2 ? -0.25 : t >= 3 && t < 4 ? 0.25 : 0),
  },
];

function round(v, digits = 5) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

const report = {
  recordedAt: new Date().toISOString(),
  physicsHz: 120,
  dtSec: DT,
  sampleStride: SAMPLE_STRIDE,
  signVerification: {},
  variants: {},
};

for (const variant of VARIANTS) {
  const files = await loadVariantFiles(variant.manifestKey);
  const hashes = Object.fromEntries(files.map((f) => [f.file, f.sha256]));

  // Verify JSBSim WASM acceleration & control signs on unmodified native variant
  const signSdk = await bootVariant(variant, files, { airspeedKts: 300, altFt: 10_000, throttleNorm: 0.65 });
  try {
    for (let i = 0; i < 60; i++) signSdk.run();
    const level = {
      cgNz: signSdk.getPropertyValue("accelerations/Nz"),
      pilotZNorm: signSdk.getPropertyValue("accelerations/n-pilot-z-norm"),
      pilotGUp: -signSdk.getPropertyValue("accelerations/n-pilot-z-norm"),
      alphaDeg: signSdk.getPropertyValue("aero/alpha-rad") * RAD_TO_DEG,
      elevatorPosNorm: signSdk.getPropertyValue("fcs/elevator-pos-norm"),
    };
    signSdk.setPropertyValue("fcs/elevator-cmd-norm", -0.5); // Pull (nose up)
    for (let i = 0; i < 120; i++) signSdk.run();
    const pull = {
      cgNz: signSdk.getPropertyValue("accelerations/Nz"),
      pilotZNorm: signSdk.getPropertyValue("accelerations/n-pilot-z-norm"),
      pilotGUp: -signSdk.getPropertyValue("accelerations/n-pilot-z-norm"),
      alphaDeg: signSdk.getPropertyValue("aero/alpha-rad") * RAD_TO_DEG,
      qDegS: signSdk.getPropertyValue("velocities/q-rad_sec") * RAD_TO_DEG,
      elevatorPosNorm: signSdk.getPropertyValue("fcs/elevator-pos-norm"),
    };
    signSdk.setPropertyValue("fcs/elevator-cmd-norm", 0.5); // Push (nose down)
    for (let i = 0; i < 120; i++) signSdk.run();
    const push = {
      cgNz: signSdk.getPropertyValue("accelerations/Nz"),
      pilotZNorm: signSdk.getPropertyValue("accelerations/n-pilot-z-norm"),
      pilotGUp: -signSdk.getPropertyValue("accelerations/n-pilot-z-norm"),
      alphaDeg: signSdk.getPropertyValue("aero/alpha-rad") * RAD_TO_DEG,
      qDegS: signSdk.getPropertyValue("velocities/q-rad_sec") * RAD_TO_DEG,
      elevatorPosNorm: signSdk.getPropertyValue("fcs/elevator-pos-norm"),
    };
    report.signVerification[variant.id] = {
      level,
      pull,
      push,
      verified: {
        cgNzPositiveUpAtLevel: level.cgNz > 0.5 && level.cgNz < 1.5,
        pilotZNormNegativeAtLevel: level.pilotZNorm < -0.5 && level.pilotZNorm > -1.5,
        pullIncreasesCgNz: pull.cgNz > level.cgNz + 0.5,
        pushDecreasesCgNz: push.cgNz < level.cgNz - 0.5,
        pullProducesNegativeElevatorSurface: pull.elevatorPosNorm < 0,
        pushProducesPositiveElevatorSurface: push.elevatorPosNorm > 0,
      },
    };
  } finally {
    signSdk.destroy();
  }

  const scenarioResults = {};
  for (const scenario of SCENARIOS) {
    const sdk = await bootVariant(variant, files, {
      airspeedKts: scenario.airspeedKts,
      altFt: scenario.altFt,
      throttleNorm: scenario.throttleNorm,
      controlLawMode: scenario.controlLawMode,
    });
    try {
      let kbAxis = createKeyboardAxisState(0);
      let autoTrimState = createAutoTrimState(scenario.autoTrim);
      let pitchTrim = sdk.getPropertyValue("fcs/pitch-trim-cmd-norm");
      const totalSteps = Math.round(scenario.durationSec / DT);
      const samples = [];
      let peakNz = -Infinity;
      let minNz = Infinity;
      let peakAlphaDeg = -Infinity;
      let minAlphaDeg = Infinity;

      for (let step = 0; step <= totalSteps; step++) {
        const t = step * DT;
        const rawDir = scenario.directionAt(t);
        let elevatorCmd = 0;
        if (scenario.inputKind === "keyboard") {
          const rates = {
            rollRateRad: sdk.getPropertyValue("velocities/p-rad_sec"),
            pitchRateRad: sdk.getPropertyValue("velocities/q-rad_sec"),
            yawRateRad: sdk.getPropertyValue("velocities/r-rad_sec"),
          };
          kbAxis = stepKeyboardAxis("elevator", kbAxis, rawDir, DT, scenario.keyboardSettings, rates);
          elevatorCmd = applyStickExpo(kbAxis.position, scenario.keyboardSettings.expo);
        } else {
          elevatorCmd = rawDir;
        }

        const qbarPsf = sdk.getPropertyValue("aero/qbar-psf");
        const vtFps = sdk.getPropertyValue("velocities/vt-fps");
        const pitched = stepPitchAutoTrim(
          autoTrimState,
          {
            dt: DT,
            pitchAccelRad: sdk.getPropertyValue("accelerations/qdot-rad_sec2"),
            pitchRateRad: sdk.getPropertyValue("velocities/q-rad_sec"),
            elevator: elevatorCmd,
            pitchTrim,
            qbarPsf,
            vtFps,
            onGround: false,
          },
          DEFAULT_AUTO_TRIM_TUNING,
        );
        autoTrimState = pitched.state;
        pitchTrim = pitched.pitchTrim;

        sdk.setPropertyValue("fcs/elevator-cmd-norm", elevatorCmd);
        sdk.setPropertyValue("fcs/pitch-trim-cmd-norm", pitchTrim);
        sdk.setPropertyValue("fcs/control-law-mode", scenario.controlLawMode);

        const nzCg = sdk.getPropertyValue("accelerations/Nz");
        const pilotG = -sdk.getPropertyValue("accelerations/n-pilot-z-norm");
        const alphaDeg = sdk.getPropertyValue("aero/alpha-rad") * RAD_TO_DEG;
        if (nzCg > peakNz) peakNz = nzCg;
        if (nzCg < minNz) minNz = nzCg;
        if (alphaDeg > peakAlphaDeg) peakAlphaDeg = alphaDeg;
        if (alphaDeg < minAlphaDeg) minAlphaDeg = alphaDeg;

        if (step % SAMPLE_STRIDE === 0) {
          samples.push({
            t: round(t, 4),
            rawDir: round(rawDir, 4),
            elevatorCmd: round(elevatorCmd, 5),
            pitchTrim: round(pitchTrim, 5),
            nzCg: round(nzCg, 4),
            pilotG: round(pilotG, 4),
            alphaDeg: round(alphaDeg, 4),
            qDegS: round(sdk.getPropertyValue("velocities/q-rad_sec") * RAD_TO_DEG, 4),
            thetaDeg: round(sdk.getPropertyValue("attitude/theta-deg"), 4),
            vcKts: round(sdk.getPropertyValue("velocities/vc-kts"), 3),
            qbarPsf: round(qbarPsf, 2),
            elevatorCmdRad: round(sdk.getPropertyValue("fcs/elevator-cmd-rad"), 5),
            elevatorPosRad: round(sdk.getPropertyValue("fcs/elevator-pos-rad"), 5),
            elevatorPosNorm: round(sdk.getPropertyValue("fcs/elevator-pos-norm"), 5),
            fbwEnabled: sdk.getPropertyValue("fcs/fbw-enabled"),
            gLoadCmd: round(sdk.getPropertyValue("fcs/g-load-command"), 5),
          });
        }
        if (step < totalSteps && !sdk.run()) {
          throw new Error(`Step ${step} failed in ${variant.id}/${scenario.id}`);
        }
      }
      const end = samples[samples.length - 1];
      scenarioResults[scenario.id] = {
        description: scenario.description,
        summary: {
          peakNz: round(peakNz, 4),
          minNz: round(minNz, 4),
          finalNz: end.nzCg,
          finalPilotG: end.pilotG,
          peakAlphaDeg: round(peakAlphaDeg, 3),
          minAlphaDeg: round(minAlphaDeg, 3),
          finalAlphaDeg: end.alphaDeg,
          finalPitchTrim: end.pitchTrim,
          finalElevatorPosNorm: end.elevatorPosNorm,
          finalThetaDeg: end.thetaDeg,
          finalVcKts: end.vcKts,
        },
        samples,
      };
    } finally {
      sdk.destroy();
    }
  }

  report.variants[variant.id] = {
    model: variant.model,
    fileHashes: hashes,
    scenarios: scenarioResults,
  };
}

const outPath = path.join(outDir, "legacy-traces.json");
await writeFile(outPath, JSON.stringify(report, null, 2));

console.log(`Wrote Legacy replay traces to ${outPath}`);
console.log("\n=== Sign Verification ===");
for (const [id, info] of Object.entries(report.signVerification)) {
  console.log(id, info.verified, {
    levelNz: round(info.level.cgNz, 3),
    levelPilotZ: round(info.level.pilotZNorm, 3),
    pullNz: round(info.pull.cgNz, 3),
    pushNz: round(info.push.cgNz, 3),
  });
}
console.log("\n=== Legacy Trace Summary ===");
for (const [variantId, vData] of Object.entries(report.variants)) {
  console.log(`\nVariant: ${variantId} (${vData.model})`);
  for (const [scId, sc] of Object.entries(vData.scenarios)) {
    console.log(`  ${scId}:`, sc.summary);
  }
}
