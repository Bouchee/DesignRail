import { createTypertRemoteInfo } from "@deepseek-ai/dsh-typert-protocol/remote-info";
import { z } from "zod";

const jsonValue = z.json();
const jsonRecord = z.record(z.string(), jsonValue);

const pingResult = () =>
	z.object({
		ok: z.boolean(),
		plugin: z.string(),
		version: z.string(),
		mode: z.string(),
	});

const inspectResult = () =>
	z.object({
		ok: z.boolean(),
		projectPath: z.string(),
		compatible: z.boolean(),
		versionReason: z.string().nullable(),
		capabilities: jsonRecord,
		tasks: jsonRecord,
		teardown: z.object({
			pgid: z.number(),
			groupReaped: z.boolean(),
			scratchRemoved: z.boolean(),
			stderr: z.string(),
		}),
	});

const writeRequest = () =>
	z.object({
		operation: z.string(),
		explicitApproval: z.boolean().optional(),
		previewDigest: z.string().optional(),
		presentationDigest: z.string().optional(),
		expectedTaskVersion: z.number().optional(),
		selectIndex: z.number().optional(),
		expectedInputDigest: z.string().optional(),
	});

const writeResult = () =>
	z.object({
		ok: z.boolean(),
		code: z.string().nullable(),
		message: z.string(),
		serverEnforced: z.boolean(),
	});

const bindingInput = () =>
	z.object({
		sessionId: z.string(),
		projectPath: z.string(),
		taskId: z.string(),
		presentationSha256: z.string().optional(),
	});

const bindingResult = () =>
	z.object({
		ok: z.boolean(),
		seq: z.number().nullable(),
		type: z.string(),
		ignorable: z.boolean(),
		error: z.string().nullable(),
	});

const readBindingsResult = () =>
	z.object({
		ok: z.boolean(),
		records: z.array(
			z.object({
				seq: z.number(),
				time: z.number(),
				type: z.string(),
				data: jsonValue,
			}),
		),
		error: z.string().nullable(),
	});

const digestInput = () =>
	z.object({
		messageText: z.string(),
		baselineReceipt: jsonRecord,
		schemeSetReceipt: jsonRecord,
	});

const digestResult = () =>
	z.object({
		ok: z.boolean(),
		expectedInputDigest: z.string(),
	});

const recoverResult = () =>
	z.object({
		ok: z.boolean(),
		projectPath: z.string(),
		compatible: z.boolean(),
		versionReason: z.string().nullable(),
		expectedCatalogVersion: z.string(),
		actualCatalogVersion: z.string().nullable(),
		capabilities: jsonRecord,
		tasks: jsonRecord,
		hosts: jsonRecord,
		previews: z.array(
			z.object({
				host: z.string(),
				sessionId: z.string(),
				path: z.string(),
				sha256: z.string(),
				pages: z.number(),
				text: z.string(),
			}),
		),
		delivery: jsonRecord,
		exportClassification: jsonRecord.nullable(),
		d52: jsonRecord,
		teardown: z.object({
			pgid: z.number(),
			groupReaped: z.boolean(),
			scratchRemoved: z.boolean(),
			stderr: z.string(),
		}),
	});

const inspectDeliveryInput = () =>
	z.object({
		projectPath: z.string(),
		delivery: jsonRecord.nullable().optional(),
		ordinaryExport: jsonRecord.nullable().optional(),
	});

const inspectDeliveryResult = () =>
	z.object({
		ok: z.boolean(),
		delivery: jsonRecord,
		exportClassification: jsonRecord.nullable(),
	});

const reviewEvidenceInput = () =>
	z.object({
		projectPath: z.string(),
		sessionId: z.string(),
		reviewPairSha256: z.string(),
		snapshotSha256: z.string(),
	});

const reviewEvidenceResult = () =>
	z.object({
		ok: z.boolean(),
		evidence: jsonRecord,
		teardown: z.object({
			pgid: z.number(),
			groupReaped: z.boolean(),
			scratchRemoved: z.boolean(),
			stderr: z.string(),
		}),
	});

const loadedSessionsResult = () =>
	z.object({
		ok: z.boolean(),
		sessionIds: z.array(z.string()),
		error: z.string().nullable(),
	});

function strParam(endpoint, name, description) {
	const codec = {
		mode: "strict",
		typeSymbol: `dsh-designrail-backend#${endpoint}:${name}`,
		create: () => z.string(),
		jsonSchema: { type: "string" },
	};
	return { name, description, source: "json", codec, strictCodec: codec };
}

function objParam(endpoint, name, description, factory, jsonSchema) {
	const codec = {
		mode: "strict",
		typeSymbol: `dsh-designrail-backend#${endpoint}:${name}`,
		create: factory,
		jsonSchema,
	};
	return { name, description, source: "json", codec, strictCodec: codec };
}

export function createDesignRailRemoteInfo() {
	return createTypertRemoteInfo(
		{
			package: "dsh-designrail-backend",
			methods: {
				"designrail/ping": {
					service: "designrail",
					description: "Return DesignRail backend plugin identity and status.",
					invocation: { kind: "direct" },
					parameters: [],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/ping:result",
						create: pingResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/inspectProject": {
					service: "designrail",
					description: "Read design_capabilities and scheme_tasks through supervised design-mcp.",
					invocation: { kind: "direct" },
					parameters: [
						strParam(
							"designrail/inspectProject",
							"projectPath",
							"Absolute project directory path.",
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/inspectProject:result",
						create: inspectResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/validateWrite": {
					service: "designrail",
					description:
						"Enforce server-side engineering write authorization rules independently of tool permission.",
					invocation: { kind: "direct" },
					parameters: [
						objParam(
							"designrail/validateWrite",
							"request",
							"Structured write request.",
							writeRequest,
							{ type: "object", additionalProperties: true },
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/validateWrite:result",
						create: writeResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/computeInputDigest": {
					service: "designrail",
					description: "Compute canonical SHA-256 expected_input_digest for selection_start.",
					invocation: { kind: "direct" },
					parameters: [
						objParam(
							"designrail/computeInputDigest",
							"input",
							"Approved selection input tuple.",
							digestInput,
							{ type: "object", additionalProperties: true },
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/computeInputDigest:result",
						create: digestResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/recordBinding": {
					service: "designrail",
					description:
						"Append an ignorable non-surface plugin:designrail/binding record to a live session.",
					invocation: { kind: "direct" },
					parameters: [
						objParam(
							"designrail/recordBinding",
							"input",
							"Session binding metadata.",
							bindingInput,
							{ type: "object", additionalProperties: true },
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/recordBinding:result",
						create: bindingResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/readBindings": {
					service: "designrail",
					description:
						"Read persisted plugin:designrail/binding records from a live or restored session.",
					invocation: { kind: "direct" },
					parameters: [strParam("designrail/readBindings", "sessionId", "Target DSH session ID.")],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/readBindings:result",
						create: readBindingsResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/recoverProject": {
					service: "designrail",
					description:
						"Recover read-only capabilities, tasks, host statuses, and paginated read_view previews without writing.",
					invocation: { kind: "direct" },
					parameters: [
						strParam(
							"designrail/recoverProject",
							"projectPath",
							"Absolute project directory path.",
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/recoverProject:result",
						create: recoverResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/reviewReport": {
					service: "designrail",
					description: "Inspect, submit or cancel independent report review.",
					invocation: { kind: "direct" },
					parameters: [
						objParam(
							"designrail/reviewReport",
							"input",
							"Current conversation and inspected version.",
							() =>
								z.strictObject({
									sessionId: z.string().min(1),
									action: z.enum(["inspect", "submit", "cancel"]),
									version: z.string().optional(),
								}),
							{ type: "object", additionalProperties: true },
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/reviewReport:result",
						create: () => jsonRecord,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/inspectDelivery": {
					service: "designrail",
					description:
						"Verify controlled delivery.md + receipt.json digests separately from ordinary JSON exports.",
					invocation: { kind: "direct" },
					parameters: [
						objParam(
							"designrail/inspectDelivery",
							"input",
							"Delivery or ordinary export classification request.",
							inspectDeliveryInput,
							{ type: "object", additionalProperties: true },
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/inspectDelivery:result",
						create: inspectDeliveryResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/inspectReviewEvidence": {
					service: "designrail",
					description:
						"Read cited evidence and uncited trial summaries for a frozen review pair via scheme_review_evidence.",
					invocation: { kind: "direct" },
					parameters: [
						objParam(
							"designrail/inspectReviewEvidence",
							"input",
							"Read-only review evidence query.",
							reviewEvidenceInput,
							{ type: "object", additionalProperties: true },
						),
					],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/inspectReviewEvidence:result",
						create: reviewEvidenceResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
				"designrail/listLoadedSessions": {
					service: "designrail",
					description: "List currently loaded DSH session IDs for ignorable binding attachment.",
					invocation: { kind: "direct" },
					parameters: [],
					result: {
						mode: "strict",
						typeSymbol: "dsh-designrail-backend#designrail/listLoadedSessions:result",
						create: loadedSessionsResult,
						jsonSchema: { type: "object", additionalProperties: true },
					},
				},
			},
		},
		z,
	);
}

const $remote = createDesignRailRemoteInfo();

export const TYPERT = {
	package: "dsh-designrail-backend",
	face: "host",
	schemas: [],
	get invocations() {
		return $remote.descriptors;
	},
	model: {
		services: [
			{
				key: "designrail",
				exportName: "DesignRailBackend",
				summary: "DesignRail private design-mcp supervisor and engineering contract service.",
				description: "DesignRail private design-mcp supervisor and engineering contract service.",
				tags: [],
				members: [
					{
						kind: "method",
						name: "reviewReport",
						signature: "@Remote reviewReport(input: ReviewRequest): Promise<ReviewResult>",
					},
					{ kind: "method", name: "ping", signature: "@Remote ping(): Promise<PingResult>" },
					{
						kind: "method",
						name: "inspectProject",
						signature: "@Remote inspectProject(projectPath: string): Promise<InspectResult>",
					},
					{
						kind: "method",
						name: "recoverProject",
						signature: "@Remote recoverProject(projectPath: string): Promise<RecoverResult>",
					},
					{
						kind: "method",
						name: "inspectDelivery",
						signature:
							"@Remote inspectDelivery(input: InspectDeliveryInput): Promise<InspectDeliveryResult>",
					},
					{
						kind: "method",
						name: "inspectReviewEvidence",
						signature:
							"@Remote inspectReviewEvidence(input: ReviewEvidenceInput): Promise<ReviewEvidenceResult>",
					},
					{
						kind: "method",
						name: "listLoadedSessions",
						signature: "@Remote listLoadedSessions(): Promise<LoadedSessionsResult>",
					},
					{
						kind: "method",
						name: "validateWrite",
						signature: "@Remote validateWrite(request: WriteRequest): Promise<WriteResult>",
					},
					{
						kind: "method",
						name: "computeInputDigest",
						signature: "@Remote computeInputDigest(input: DigestInput): Promise<DigestResult>",
					},
					{
						kind: "method",
						name: "recordBinding",
						signature: "@Remote recordBinding(input: BindingInput): Promise<BindingResult>",
					},
					{
						kind: "method",
						name: "readBindings",
						signature: "@Remote readBindings(sessionId: string): Promise<ReadBindingsResult>",
					},
				],
				types: [],
			},
		],
		events: [],
		objects: [],
	},
};
