export { TasdiqError } from './errors/tasdiq-error.js';

export {
  foreignMessage,
  tryClassify,
  tryOwned,
  tryPromiseClassify,
  type Classify,
} from './errors/try-owned.js';

export type { Result } from './result.js';

export { CONTRACT_JSON_SCHEMAS, serializeContractSchema } from './schema/json-schema.js';

export {
  SchemaDecodeError,
  parseWithSchema,
  parseWithSchemaEffect,
  parseWithSchemaSync,
  formatContractIssues,
  parseAgentCompletion,
  parseAgentRequest,
  parseAgentResponse,
  droppedOtlpTraceWarning,
  parseMetricRequest,
  parseMetricResult,
  parseTrace,
} from './schema/parse.js';

export type { ContractIssue, ContractWarning, ParseReport } from './schema/parse.js';

export {
  AGENT_COMPLETION_PROTOCOL,
  AGENT_PROTOCOL,
  AGENT_RESOURCE_SCHEMA_ID,
  CASE_SCHEMA_ID,
  CLI_ERROR_CATALOG_SCHEMA_ID,
  CLI_EVENT_SCHEMA_ID,
  CLI_HELP_SCHEMA_ID,
  CLI_RESULT_SCHEMA_ID,
  COMMAND_REQUEST_SCHEMA_ID,
  DATASET_SCHEMA_ID,
  EVAL_RUN_SCHEMA_ID,
  METRIC_PROTOCOL,
  METRIC_PRESET_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  METRIC_TEST_FIXTURE_SCHEMA_ID,
  PROJECT_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  TRACE_SCHEMA_ID,
  WEBSOCKET_EVIDENCE_SCHEMA_ID,
  WEBSOCKET_REQUEST_PROTOCOL,
} from './schema/identifiers.js';

export {
  agentCallbackSchema,
  agentErrorSchema,
  agentRequestSchema,
  storyCorrectionSchema,
  turnWriterInputSchema,
  isAgentErrorResponse,
} from './agent/protocol.js';

export type {
  AgentCallback,
  AgentErrorResponse,
  AgentRequest,
  StoryCorrection,
  TurnWriterInput,
  AgentResponse,
} from './agent/protocol.js';

export { artifactPathSchema, artifactSchema, inlineArtifactSchema } from './agent/artifact.js';

export type { Artifact, InlineArtifact, ReferenceArtifact } from './agent/artifact.js';

export { agentCompletionSchema } from './agent/completion.js';

export type { AgentCompletion } from './agent/completion.js';

export { jsonlBridgeOutputSchema } from './agent/jsonl-bridge.js';

export {
  webSocketConnectionModeSchema,
  webSocketTransportSchema,
} from './agent/websocket-contract.js';

export type {
  WebSocketAttemptEvidence,
  WebSocketErrorClassification,
} from './agent/websocket-evidence.js';

export { spanKindSchema, spanStatusSchema, traceSchema } from './trace/protocol.js';

export type { Span, SpanKind, Trace } from './trace/protocol.js';

export { assertionCheckSchema, spanFilterSchema } from './metric/protocol.js';

export type {
  AssertionCheck,
  LeafAssertionCheck,
  MetricDefinition,
  MetricRequest,
  MetricResult,
  SpanFilter,
  ToolArgumentMatcher,
} from './metric/protocol.js';

export { METRIC_PRESETS, metricPresetIdSchema, metricPresetSchema } from './metric/presets.js';

export type { MetricPreset, MetricPresetId } from './metric/presets.js';

export { metricTestFixtureSchema } from './metric/test-fixture.js';

export type { MetricTestFixture } from './metric/test-fixture.js';

export {
  IDENTIFIER_LIMIT,
  caseFolderSchema,
  durationMillisecondsSchema,
  environmentNameSchema,
  isJsonArray,
  isJsonValue,
  isString,
  isNumber,
  isBoolean,
  isJsonObject,
  rawExcerptSchema,
  resourceIdSchema,
} from './project/shared.js';

export type { JsonValue, RawExcerpt, SecretReference } from './project/shared.js';

export {
  escapeJsonPointerSegment,
  parseJsonPointer,
  readJsonPointer,
  readUntrustedJsonPointer,
  resolveJsonPointer,
  splitJsonPointer,
  toJsonPointer,
} from './schema/json-pointer.js';

export { REDACTED, looksLikeToken, redactTyped, redactTypedCaseId } from './project/token-text.js';

export { projectManifestSchema } from './project/manifest.js';

export type { ProjectManifest } from './project/manifest.js';

export { evalAgentCompatibility } from './project/eval-agent-compatibility.js';

export { projectResourcesSchema } from './project/resources-snapshot.js';

export type { ProjectResources } from './project/resources-snapshot.js';

export { agentResourceSchema } from './project/resources/agent.js';

export type { AgentResource } from './project/resources/agent.js';

export {
  argvSchema,
  httpRequestTemplateSchema,
  agentTransportSchema,
  jsonlBridgeTransportSchema,
  streamFormatSchema,
  cliStdoutSchema,
  type StreamFormat,
  streamIncrementalOutputModeSchema,
  streamTransportSchema,
  vercelSandboxSchema,
} from './project/resources/agent-transports.js';

export type {
  Argv,
  MappedCliMapping,
  HttpRequestTemplate,
  HttpHeaderValue,
  VercelSandbox,
} from './project/resources/agent-transports.js';

export { authoringTestCaseSchema, testCaseSchema } from './project/resources/case.js';

export type { TestCase } from './project/resources/case.js';

export {
  datasetImportDestinationSchema,
  datasetResourceSchema,
} from './project/resources/dataset.js';

export type { DatasetImportMapping, DatasetResource } from './project/resources/dataset.js';

export { metricResourceSchema } from './project/resources/metric.js';

export type { MetricResource } from './project/resources/metric.js';

export { testResourceSchema, turnWriterSchema } from './project/resources/test.js';

export type { TestResource, TurnWriter } from './project/resources/test.js';

export {
  cliFailureResultSchema,
  cliHelpArgumentSchema,
  cliHelpOptionSchema,
  cliSuccessResultSchema,
  cliErrorCatalogSchema,
  cliEventSchema,
  cliHelpSchema,
  cliResultSchema,
} from './cli/protocol.js';

export type {
  CliError,
  CliErrorCatalog,
  CliErrorDefinition,
  CliEvent,
  CliExitCode,
  CliFailureExitCode,
  CliFailureResult,
  CliHelp,
  CliResult,
  CliSuccessResult,
  CliWarning,
} from './cli/protocol.js';

export { commandRequestSchema } from './cli/command-request.js';

export type { CommandRequest } from './cli/command-request.js';

export {
  caseImportOptionsSchema,
  importConflictPolicySchema,
  importDedupePolicySchema,
  importFormatSchema,
  testCheckSchema,
} from './cli/command-request/test.js';

export type {
  CaseImportOptions,
  ImportConflictPolicy,
  ImportDedupePolicy,
  ImportFormat,
  TestCheck,
} from './cli/command-request/test.js';

export {
  caseOutcomeSchema,
  caseVerdictSchema,
  invocationDiagnosticsSchema,
  storyTurnReceiptsSchema,
  invocationErrorCodeSchema,
  isPermanentInvocationError,
  warningCodeSchema,
} from './eval/execution.js';

export type {
  CaseOutcome,
  InvocationDiagnostics,
  InvocationErrorCode,
  WarningCode,
} from './eval/execution.js';

export { caseSelectionSchema, testIdListSchema } from './eval/selection.js';

export type { CaseSelection, CaseSelectionSummary, SelectionResult } from './eval/selection.js';

export {
  LATEST_RUN,
  evalOutputModeSchema,
  evalRunEffectiveCommandSchema,
  evalRunIdSchema,
  evalRunRequestSchema,
  evalRunSchema,
  evalRunSnapshotSchema,
} from './eval/run.js';

export type {
  EvalOutputMode,
  EvalRun,
  EvalRunEffectiveCommand,
  EvalRunRequest,
  EvalRunSelectedCase,
  EvalRunSnapshot,
} from './eval/run.js';

export { evalCancelRequestSchema, evalCancelResultSchema } from './eval/cancel.js';

export type { EvalCancelRequest, EvalCancelResult } from './eval/cancel.js';

export {
  evalEventSchema,
  evalFinalResultDataSchema,
  evalRunFailureDetailsSchema,
} from './eval/event.js';

export type {
  EvalEvent,
  EvalPassGateResult,
  EvalFinalResultData,
  EvalRunFailureDetails,
  EvalRunSummary,
} from './eval/event.js';

export {
  CASE_REASON_LIMIT,
  FAILING_CASE_LIMIT,
  INPUT_EXCERPT_LIMIT,
  REGRESSED_CASE_LIMIT,
  TOOL_CALL_LIMIT,
  caseDetailSchema,
  caseResultSchema,
} from './eval/case-result.js';

export type {
  BaselineComparison,
  CaseDetail,
  CaseResult,
  CaseTurn,
  FailingCase,
  FailingCaseList,
  MetricOutcomes,
  SampledCaseList,
  TraceSummary,
} from './eval/case-result.js';

export { changeResultSchema } from './cli/change-result.js';

export type {
  ChangeResult,
  ChangedResource,
  FieldChange,
  ImportSummary,
  ResourceReference,
  SemanticOperation,
} from './cli/change-result.js';

export { runComparisonSchema } from './eval/run-comparison.js';

export type { RunComparison } from './eval/run-comparison.js';

export { runDetailSchema, runFailureReasonSchema, storedRunSchema } from './eval/stored-run.js';

export type { CaseFilter, RunDetail, RunFailureReason, StoredRun } from './eval/stored-run.js';

export { evalEventStreamSchema } from './eval/event-stream.js';

export type { EvalEventStream } from './eval/event-stream.js';

export {
  PORTABLE_MAX_UPLOAD_BYTES,
  PORTABLE_MAX_FILES,
  PORTABLE_MAX_FILE_BYTES,
  PORTABLE_MAX_TOTAL_FILE_BYTES,
  portableProjectBundleSchema,
  cloudRunRequestSchema,
  cloudQueueMessageSchema,
} from './cloud/project-bundle.js';

export type {
  PortableProjectBundle,
  CloudRunRequest,
  CloudQueueMessage,
} from './cloud/project-bundle.js';

export { looseStruct, stripStruct } from './schema/objects.js';

export type { SchemaDiagnostic } from './internal/issues.js';

export { DEFAULT_REQUEST_BYTES } from './agent/request-limits.js';

export { formatPassGate } from './eval/format-pass-gate.js';

export { MAX_EVAL_CONCURRENCY } from './schema/scalars.js';

export {
  requestPlaceholders,
  unsupportedInputPlaceholder,
  mapsInput,
  hasUnknownRequestPlaceholder,
  type RequestPlaceholder,
  caseInputPointers,
} from './agent/request-placeholders.js';
