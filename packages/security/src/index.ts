export { ConsentPolicy, freezeDestination, type ConnectionConsent, type ConsentPrompt } from "./consent.js";
export {
  CredentialError,
  MAX_SECRET_BYTES,
  SecretServiceCredentials,
  type CredentialErrorCode,
  type SecretReader,
  type SecretServiceOptions,
} from "./credentials.js";
export { privateRuntimeDirectory, type LocalPathError, type PathResult } from "./local-paths.js";
export {
  observeDesktopLock,
  type DesktopLockObserver,
  type DesktopLockSample,
  type DesktopLockReason,
} from "./desktop-lock.js";
export {
  acquireProfileOwnership,
  claimIndependentWriter,
  claimMemoryWriter,
  locateControl,
  type ControlLocation,
  type OwnershipError,
  type OwnershipResult,
  type ProfileOwnership,
  type IndependentWriterLease,
  type WriterLease,
} from "./ownership.js";
export {
  CONTROL_REQUEST_MAX_BYTES,
  CONTROL_RESPONSE_MAX_BYTES,
  sendControl,
  serveControl,
  type ControlCallResult,
  type ControlHandler,
  type ControlResponse,
  type ControlServer,
  type ServeResult,
} from "./control.js";
export {
  MAX_ARGUMENT_BYTES,
  ToolExecutor,
  type Delegation,
  type DenialReason,
  type Dispatcher,
  type DispatchResult,
  type ExecutionOutcome,
  type ExecutorOptions,
  type GrantRequest,
  type GrantResult,
  type Invocation,
  type OperationConfirmer,
  type OperationView,
  type Proposal,
  type ProposalResult,
  type ToolIdentity,
  type ToolReference,
  type ToolRegistration,
  type ToolTarget,
} from "./executor.js";
export type {
  IndependentToolBinding,
  IndependentToolBindRefusal,
  IndependentToolBindResult,
  IndependentToolDefinition,
  IndependentToolRequest,
  IndependentToolView,
} from "./independent-tool.js";
export {
  ModuleLauncher,
  type LaunchRefusal,
  type LaunchResult,
  type ModuleLaunch,
  type ModuleProcess,
  type ProcessExit,
} from "./sandbox.js";
export {
  createX11DesktopSurface,
  CURATED_DESKTOP_APPS,
  curatedDesktopApp,
  isCuratedDesktopApp,
  DesktopSurfaceError,
  type AllowedDesktopApp,
  type DesktopActionOutcome,
  type DesktopSurface,
  type DesktopSurfaceAction,
  type DesktopSurfaceErrorReason,
  type DesktopSurfaceReason,
  type DesktopSurfaceStatus,
  type DesktopWindowInfo,
  type DesktopWindowTarget,
} from "./desktop-surface.js";
