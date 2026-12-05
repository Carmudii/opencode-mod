export * as IosSimulator from "./ios-simulator.js"
import { Schema } from "effect"
import { optional } from "./schema.js"

export const HierarchyKind = Schema.Literals(["accessibility", "full"])

const coordinate = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Action = Schema.Union([
  Schema.Struct({ type: Schema.Literal("tap"), x: coordinate, y: coordinate }),
  Schema.Struct({ type: Schema.Literal("longPress"), x: coordinate, y: coordinate }),
  Schema.Struct({
    type: Schema.Literal("swipe"),
    fromX: coordinate,
    fromY: coordinate,
    toX: coordinate,
    toY: coordinate,
    durationMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10000 }))),
  }),
  Schema.Struct({ type: Schema.Literal("scroll"), direction: Schema.Literals(["up", "down", "left", "right"]) }),
  Schema.Struct({
    type: Schema.Literal("inputText"),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    key: Schema.Literals(["Home", "Enter", "Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]),
  }),
  Schema.Struct({ type: Schema.Literal("appearance"), mode: Schema.Literals(["light", "dark"]) }),
])
export const ActionInput = Schema.Struct({ udid: Schema.String.check(Schema.isMinLength(1)), action: Action })

const bundleId = Schema.String.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+$/),
)
const Time = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/))
const Battery = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
export const SystemCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("openUrl"),
    url: Schema.String.check(Schema.isMaxLength(8192), Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s\x00-\x1f]+$/)),
  }),
  Schema.Struct({ action: Schema.Literal("launch"), bundleId }),
  Schema.Struct({ action: Schema.Literal("terminate"), bundleId }),
  Schema.Struct({ action: Schema.Literal("appearance"), value: Schema.Literals(["light", "dark"]) }),
  Schema.Struct({ action: Schema.Literal("contrast"), value: Schema.Literals(["enabled", "disabled"]) }),
  Schema.Struct({ action: Schema.Literal("statusBar"), time: Time, batteryLevel: Schema.optionalKey(Battery) }),
  Schema.Struct({ action: Schema.Literal("statusBar"), time: Schema.optionalKey(Time), batteryLevel: Battery }),
  Schema.Struct({
    action: Schema.Literal("location"),
    latitude: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    longitude: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  }),
  ...(["clearLocation", "clearStatusBar", "screenshot", "pasteboardRead", "listApps"] as const).map((action) =>
    Schema.Struct({ action: Schema.Literal(action) }),
  ),
  Schema.Struct({
    action: Schema.Literal("video"),
    seconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  }),
  Schema.Struct({
    action: Schema.Literal("pasteboardWrite"),
    text: Schema.String.check(Schema.isMaxLength(1024 * 1024)),
  }),
  Schema.Struct({
    action: Schema.Literal("orientation"),
    value: Schema.Literals(["portrait", "landscapeLeft", "landscapeRight", "portraitUpsideDown"]),
  }),
])
export const SystemInput = Schema.Struct({ udid: Schema.String.check(Schema.isMinLength(1)), command: SystemCommand })
export const SystemOutput = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
})

const componentIdentifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))
const identityString = Schema.NonEmptyString.check(Schema.isMaxLength(256))
const nativePath = Schema.String.check(Schema.isMaxLength(24575), Schema.isPattern(/^\d+(?:\/\d+)*$/))
const nativeIdentity = {
  nativeInstanceId: identityString,
  nativePath,
  runtimeSessionId: identityString,
  buildId: identityString,
}
const sceneTarget = { udid: Schema.NonEmptyString, bundleId }
const inspectionCursor = Schema.NonEmptyString.check(Schema.isMaxLength(300))
export interface InspectionFrameInput extends Schema.Schema.Type<typeof InspectionFrameInput> {}
export const InspectionFrameInput = Schema.Struct({
  ...sceneTarget,
  after: optional(inspectionCursor),
  fresh: optional(Schema.Boolean.annotate({ description: "Require a sample captured after this request begins." })),
})
export const ViewSceneInput = Schema.Struct({
  ...sceneTarget,
  includeTextures: optional(
    Schema.Boolean.annotate({ description: "Include isolated layer images. Defaults to true." }),
  ),
})
export const ViewLayerInput = Schema.Struct({ ...sceneTarget, ...nativeIdentity })
export const SourceMapInput = Schema.Struct({
  peerIdentifier: Schema.optionalKey(componentIdentifier),
  capture: Schema.optionalKey(Schema.Literal("fresh")),
  udid: Schema.String,
  bundleId,
  identifier: Schema.String.check(Schema.isMaxLength(1024)),
  nativeInstanceId: Schema.optionalKey(identityString),
  nativePath: Schema.optionalKey(nativePath),
  buildId: Schema.optionalKey(identityString),
  runtimeSessionId: Schema.optionalKey(identityString),
})
const Frame = Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number })
const Screen = Schema.Struct({
  contentSizeCategory: Schema.optionalKey(Schema.String),
  userInterfaceStyle: Schema.optionalKey(Schema.Literals(["light", "dark"])),
  interfaceOrientation: Schema.optionalKey(
    Schema.Literals(["portrait", "portraitUpsideDown", "landscapeLeft", "landscapeRight"]),
  ),
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
})
const scenePath = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
)
const point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite })
const layerFields = {
  instanceId: identityString,
  path: scenePath,
  className: Schema.NonEmptyString.check(Schema.isMaxLength(16384)),
  identifier: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  parentId: Schema.optionalKey(identityString),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  effectivelyHidden: Schema.optionalKey(Schema.Boolean),
  windowLevel: Schema.optionalKey(Schema.Finite),
  quad: Schema.optionalKey(Schema.Array(point).check(Schema.isMinLength(4), Schema.isMaxLength(4))),
  bounds: Schema.Struct({ x: Schema.Finite, y: Schema.Finite, width: Schema.Finite, height: Schema.Finite }),
  siblingIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  zPosition: Schema.Finite,
  hidden: Schema.Boolean,
  alpha: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  clipsToBounds: Schema.Boolean,
}
const sceneIdentity = {
  bundleId,
  runtimeSessionId: identityString,
  buildId: identityString,
  capturedAt: Schema.NonEmptyString,
}
const pixelDimension = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }))
export interface InspectionFrame extends Schema.Schema.Type<typeof InspectionFrame> {}
export const InspectionFrame = Schema.Struct({
  ...sceneIdentity,
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
  screen: Screen,
  pixelWidth: pixelDimension,
  pixelHeight: pixelDimension,
  image: Schema.String.check(Schema.isMaxLength(4 * 1024 * 1024), Schema.isPattern(/^data:image\/jpeg;base64,/)),
  nodes: Schema.Array(
    Schema.Struct({
      ...layerFields,
      clip: optional(Schema.Array(point).check(Schema.isMinLength(3), Schema.isMaxLength(64))),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
})
export type InspectionFrameOutput = typeof InspectionFrameOutput.Type
export const InspectionFrameOutput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("frame"), cursor: inspectionCursor, ...InspectionFrame.fields }),
  Schema.Struct({ kind: Schema.Literal("idle"), cursor: inspectionCursor }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
])
export const ViewSceneOutput = Schema.Struct({
  ...sceneIdentity,
  screen: Screen,
  truncated: Schema.Boolean,
  omittedSubtrees: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  nodes: Schema.Array(
    Schema.Struct({
      ...layerFields,
      texture: Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("isolated"),
          image: Schema.String.check(Schema.isMaxLength(1400000)),
          pixelWidth: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 })),
          pixelHeight: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 })),
        }),
        Schema.Struct({
          kind: Schema.Literal("unavailable"),
          reason: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
        }),
      ]),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(65536)),
})
const viewRelative = Schema.Struct({
  instanceId: identityString,
  path: scenePath,
  className: layerFields.className,
  identifier: layerFields.identifier,
})
export const ViewLayerOutput = Schema.Struct({
  ...sceneIdentity,
  layer: Schema.Struct(layerFields),
  parent: Schema.optionalKey(viewRelative),
  children: Schema.Array(viewRelative).check(Schema.isMaxLength(16)),
  childCount: Schema.Int,
  truncated: Schema.Boolean,
})
const Build = Schema.Struct({
  id: Schema.String,
  gitRevision: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/))),
})
const BindingInfo = {
  kind: Schema.Literals(["creation", "usage", "property", "constraint", "modifier"]),
  name: Schema.String,
  fingerprint: Schema.String,
  evidence: Schema.String,
  fileSHA256: Schema.String,
  buildId: Schema.String,
  instanceId: Schema.String,
  targetId: Schema.optionalKey(Schema.String),
}
const Binding = Schema.Struct({ ...BindingInfo, file: Schema.String, startLine: Schema.Int, endLine: Schema.Int })
const Registration = Schema.Struct({ ...BindingInfo, file: Schema.String, line: Schema.Int, endLine: Schema.Int })
const VerifiedRange = Schema.Struct({
  language: Schema.optionalKey(Schema.Literal("swift")),
  typeName: Schema.optionalKey(Schema.String),
  functionName: Schema.optionalKey(Schema.String),
  symbol: Schema.optionalKey(Schema.String),
  syntaxFingerprint: Schema.optionalKey(Schema.String),
  fileIdModule: Schema.optionalKey(Schema.String),
  workspaceAbsolutePath: Schema.optionalKey(Schema.String),
  repositoryPath: Schema.optionalKey(Schema.String),
  gitHead: Schema.optionalKey(Schema.String),
  buildGitRevision: Schema.optionalKey(Schema.String),
  origin: Schema.optionalKey(Schema.Struct({ startLine: Schema.Int, endLine: Schema.Int, sha256: Schema.String })),
  file: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  startColumn: Schema.Int,
  endColumn: Schema.Int,
  sha256: Schema.String,
  snippet: Schema.String,
  confidence: Schema.Literals(["exact", "relocated"]),
  evidenceKind: Schema.Literal("fingerprint"),
})
const SourceRange = Schema.Struct({
  evidenceLabel: Schema.optionalKey(Schema.Literal("identifier candidate")),
  file: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  confidence: Schema.Literals(["exact", "relocated", "heuristic"]),
  evidenceKind: Schema.optionalKey(Schema.Literals(["identifier", "fingerprint"])),
})
const Edge = Schema.Struct({
  ownerId: Schema.optionalKey(Schema.String),
  registeredFor: Schema.optionalKey(Schema.String),
  runtimeClass: Schema.optionalKey(Schema.String),
  axis: Schema.optionalKey(Schema.Literals(["horizontal", "vertical", "mixed"])),
  id: Schema.String,
  identifier: Schema.optionalKey(Schema.String),
  firstItem: Schema.optionalKey(Schema.String),
  secondItem: Schema.optionalKey(Schema.String),
  firstAttribute: Schema.String,
  secondAttribute: Schema.String,
  relation: Schema.String,
  multiplier: Schema.Number,
  constant: Schema.Number,
  priority: Schema.Number,
  isActive: Schema.Boolean,
})
const Properties = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
)
const GraphFields = {
  safeAreaFrame: Schema.optionalKey(Frame),
  layoutGuides: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        identifier: Schema.String,
        frame: Frame,
        screenFrame: Schema.optionalKey(Frame),
      }),
    ),
  ),
  geometry: Schema.optionalKey(
    Schema.Struct({ bounds: Frame, center: Schema.Struct({ x: Schema.Number, y: Schema.Number }) }),
  ),
  appearance: Schema.optionalKey(
    Schema.Struct({
      alpha: Schema.Number,
      isHidden: Schema.Boolean,
      backgroundColor: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
    }),
  ),
  properties: Schema.optionalKey(Properties),
}
export const EvidenceManifest = Schema.Struct({
  build: Build,
  entries: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      startLine: Schema.Int,
      endLine: Schema.Int,
      fingerprint: Schema.String,
      evidence: Schema.String,
      fileSHA256: Schema.String,
    }),
  ),
})
const RuntimeNode = Schema.Struct({
  ...GraphFields,
  layoutConstraints: Schema.optionalKey(Schema.Array(Edge)),
  instanceId: Schema.optionalKey(Schema.String),
  bindings: Schema.optionalKey(Schema.Array(Binding)),
  registrations: Schema.optionalKey(Schema.Array(Registration)),
  path: Schema.Array(Schema.Int),
  className: Schema.String,
  identifier: Schema.optionalKey(Schema.String),
  frame: Frame,
  constraints: Schema.Array(Schema.String),
  source: Schema.optionalKey(Schema.Struct({ file: Schema.String, line: Schema.Int, identifier: Schema.String })),
})
export const RuntimeExport = Schema.Struct({
  previewActive: Schema.optionalKey(Schema.Boolean),
  previewEnabled: Schema.optionalKey(Schema.Boolean),
  screen: Schema.optionalKey(Screen),
  refresh: Schema.optionalKey(
    Schema.Struct({
      sessionId: Schema.String,
      nonce: Schema.optionalKey(Schema.String),
      componentCapture: Schema.optionalKey(Schema.Boolean),
      viewHierarchy: Schema.optionalKey(Schema.Boolean),
      inspectionFrame: optional(Schema.Boolean),
      inspectionFrameTargetFPS: optional(Schema.Number),
    }),
  ),
  schemaVersion: Schema.Literal(1),
  build: Schema.optionalKey(Build),
  buildId: Schema.optionalKey(Schema.String),
  bundleId,
  capturedAt: Schema.String,
  nodes: Schema.Array(RuntimeNode),
})
export const SourceMapOutput = Schema.Struct({
  peer: Schema.optionalKey(
    Schema.Struct({ identifier: componentIdentifier, frames: Schema.Array(Frame).check(Schema.isMaxLength(2)) }),
  ),
  runtimeSessionId: Schema.optionalKey(Schema.String),
  previewActive: Schema.optionalKey(Schema.Boolean),
  previewEnabled: Schema.optionalKey(Schema.Boolean),
  screen: Schema.optionalKey(Screen),
  build: Schema.optionalKey(Build),
  capturedAt: Schema.String,
  matches: Schema.Array(
    Schema.Struct({
      ...GraphFields,
      identifier: Schema.optionalKey(Schema.String),
      relatedDirections: Schema.optionalKey(Schema.Record(Schema.String, Schema.Literals(["ltr", "rtl"]))),
      relatedFrames: Schema.optionalKey(Schema.Record(Schema.String, Frame)),
      constraintDetails: Schema.optionalKey(Schema.Array(Edge)),
      className: Schema.String,
      path: Schema.Array(Schema.Int),
      constraints: Schema.Array(Schema.String),
      frame: Frame,
      source: Schema.optionalKey(SourceRange),
      instanceId: Schema.optionalKey(Schema.String),
      bindings: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            ...BindingInfo,
            evidence: Schema.optionalKey(Schema.String),
            verification: Schema.Literals(["exact", "relocated", "unverified"]),
            startLine: Schema.Int,
            endLine: Schema.Int,
            source: Schema.optionalKey(VerifiedRange),
          }),
        ),
      ),
    }),
  ),
})

const positive = Schema.Int.check(Schema.isGreaterThan(0))
export const SourceTargetsInput = Schema.Struct({
  udid: Schema.String,
  bundleId,
  file: Schema.NonEmptyString,
  startLine: positive,
  endLine: positive,
  startColumn: Schema.optionalKey(positive),
  endColumn: Schema.optionalKey(positive),
  sha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
})
export const SourceTargetsOutput = Schema.Struct({
  selectionBasis: Schema.Literals(["matchedFileHash", "currentWorkspace"]),
  capturedAt: Schema.String,
  build: Schema.optionalKey(Build),
  screen: Schema.optionalKey(Screen),
  matches: Schema.Array(
    Schema.Struct({
      identifier: Schema.String,
      instanceId: Schema.String,
      path: Schema.Array(Schema.Int),
      frame: Frame,
      kind: BindingInfo.kind,
      name: Schema.String,
      source: VerifiedRange,
    }),
  ),
})

export const SourceCandidatesInput = Schema.Struct({
  identifier: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(256),
    Schema.isPattern(/^(?!.*[\x00-\x1f\x7f])(?=.*\S).*$/u),
  ),
})
export const SourceCandidatesOutput = Schema.Struct({
  status: Schema.Literals(["none", "unique", "alternatives", "incomplete"]),
  candidates: Schema.Array(
    Schema.Struct({
      label: Schema.Literal("candidate"),
      kind: Schema.Literals(["accessibility", "constraint"]),
      file: Schema.String,
      line: Schema.Int,
      snippet: Schema.String,
      fingerprint: Schema.String,
      sha256: Schema.String,
    }),
  ),
})
