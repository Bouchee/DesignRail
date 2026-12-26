const React = require("react");
const { z } = require("zod");
const { createSnapshotStore } = require("@deepseek-ai/dsh-client-store");

const h = React.createElement;
const PANEL_ID = "designrail.workbench";
const INSPECTOR_ID = "dsh-designrail-frontend/inspector";
const INSPECTOR_KIND = "designrailInspector";
const NS = "designrail";
const BINDING_RECORD = "plugin:designrail/binding";

const jsonValue = z.json();
const jsonRecord = z.record(z.string(), jsonValue);

function strParam(endpoint, name, description) {
	const codec = {
		mode: "strict",
		typeSymbol: "dsh-designrail-backend#" + endpoint + ":" + name,
		create: () => z.string(),
		jsonSchema: { type: "string" },
	};
	return { name, wire: name, description, source: "json", codec, strictCodec: codec };
}

function objParam(endpoint, name, description, factory) {
	const codec = {
		mode: "strict",
		typeSymbol: "dsh-designrail-backend#" + endpoint + ":" + name,
		create: factory,
		jsonSchema: { type: "object", additionalProperties: true },
	};
	return { name, wire: name, description, source: "json", codec, strictCodec: codec };
}

const teardownSchema = z.object({
	pgid: z.number(),
	groupReaped: z.boolean(),
	scratchRemoved: z.boolean(),
	stderr: z.string(),
});

const reviewFindings = z.array(
	z.object({
		kind: z.string(),
		location: z.string(),
		basis: z.string(),
		difference: z.string(),
		action: z.string(),
	}),
);
const reviewResult = z.object({
	ok: z.boolean(),
	status: z.enum([
		"ready",
		"running",
		"pass",
		"revise",
		"incomplete",
		"cancelled",
		"failed",
		"unavailable",
		"stale",
	]),
	version: z.string().optional(),
	reportDigest: z.string().optional(),
	attemptId: z.string().optional(),
	preview: z.string().optional(),
	summary: z.string().optional(),
	error: z.string().optional(),
	findings: reviewFindings.optional(),
	phase: z.enum(["review", "repair", "recheck"]).optional(),
	repairAttempted: z.boolean().optional(),
	initialReview: z
		.object({ summary: z.string(), findings: reviewFindings, reportDigest: z.string() })
		.optional(),
	evidence: z
		.array(z.object({ id: z.string(), source: z.string(), sha256: z.string() }))
		.optional(),
});

const REMOTE_CONTRIBUTION = {
	package: "dsh-designrail-backend",
	descriptors: [
		{
			id: "dsh-designrail-backend#designrail/reviewReport",
			service: "designrail",
			namespace: "designrail",
			method: "reviewReport",
			description: "Inspect, submit or cancel independent report review.",
			invocation: { kind: "direct" },
			parameters: [
				objParam(
					"designrail/reviewReport",
					"input",
					"Current conversation and inspected version.",
					() =>
						z.object({
							sessionId: z.string(),
							action: z.enum(["inspect", "submit", "cancel"]),
							version: z.string().optional(),
						}),
				),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/reviewReport:result",
				create: () => reviewResult,
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/ping",
			service: "designrail",
			namespace: "designrail",
			method: "ping",
			description: "Return DesignRail backend plugin identity and status.",
			invocation: { kind: "direct" },
			parameters: [],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/ping:result",
				create: () =>
					z.object({ ok: z.boolean(), plugin: z.string(), version: z.string(), mode: z.string() }),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/inspectProject",
			service: "designrail",
			namespace: "designrail",
			method: "inspectProject",
			description: "Read design_capabilities and scheme_tasks through supervised design-mcp.",
			invocation: { kind: "direct" },
			parameters: [
				strParam("designrail/inspectProject", "projectPath", "Absolute project directory path."),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/inspectProject:result",
				create: () =>
					z.object({
						ok: z.boolean(),
						projectPath: z.string(),
						compatible: z.boolean(),
						versionReason: z.string().nullable(),
						capabilities: jsonRecord,
						tasks: jsonRecord,
						teardown: teardownSchema,
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/recoverProject",
			service: "designrail",
			namespace: "designrail",
			method: "recoverProject",
			description:
				"Recover read-only capabilities, tasks, host statuses, and paginated read_view previews without writing.",
			invocation: { kind: "direct" },
			parameters: [
				strParam("designrail/recoverProject", "projectPath", "Absolute project directory path."),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/recoverProject:result",
				create: () =>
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
						teardown: teardownSchema,
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/inspectDelivery",
			service: "designrail",
			namespace: "designrail",
			method: "inspectDelivery",
			description:
				"Verify controlled delivery.md + receipt.json digests separately from ordinary JSON exports.",
			invocation: { kind: "direct" },
			parameters: [
				objParam(
					"designrail/inspectDelivery",
					"input",
					"Delivery or ordinary export request.",
					() =>
						z.object({
							projectPath: z.string(),
							delivery: jsonRecord.nullable().optional(),
							ordinaryExport: jsonRecord.nullable().optional(),
						}),
				),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/inspectDelivery:result",
				create: () =>
					z.object({
						ok: z.boolean(),
						delivery: jsonRecord,
						exportClassification: jsonRecord.nullable(),
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/inspectReviewEvidence",
			service: "designrail",
			namespace: "designrail",
			method: "inspectReviewEvidence",
			description:
				"Read cited evidence and uncited trial summaries for a frozen review pair via scheme_review_evidence.",
			invocation: { kind: "direct" },
			parameters: [
				objParam(
					"designrail/inspectReviewEvidence",
					"input",
					"Read-only review evidence query.",
					() =>
						z.object({
							projectPath: z.string(),
							sessionId: z.string(),
							reviewPairSha256: z.string(),
							snapshotSha256: z.string(),
						}),
				),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/inspectReviewEvidence:result",
				create: () =>
					z.object({
						ok: z.boolean(),
						evidence: jsonRecord,
						teardown: teardownSchema,
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/listLoadedSessions",
			service: "designrail",
			namespace: "designrail",
			method: "listLoadedSessions",
			description: "List currently loaded DSH session IDs for ignorable binding attachment.",
			invocation: { kind: "direct" },
			parameters: [],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/listLoadedSessions:result",
				create: () =>
					z.object({
						ok: z.boolean(),
						sessionIds: z.array(z.string()),
						error: z.string().nullable(),
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/validateWrite",
			service: "designrail",
			namespace: "designrail",
			method: "validateWrite",
			description:
				"Enforce server-side engineering write authorization rules independently of tool permission.",
			invocation: { kind: "direct" },
			parameters: [
				objParam("designrail/validateWrite", "request", "Structured write request.", () =>
					z.object({
						operation: z.string(),
						explicitApproval: z.boolean().optional(),
						previewDigest: z.string().optional(),
						presentationDigest: z.string().optional(),
						expectedTaskVersion: z.number().optional(),
						selectIndex: z.number().optional(),
						expectedInputDigest: z.string().optional(),
					}),
				),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/validateWrite:result",
				create: () =>
					z.object({
						ok: z.boolean(),
						code: z.string().nullable(),
						message: z.string(),
						serverEnforced: z.boolean(),
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/computeInputDigest",
			service: "designrail",
			namespace: "designrail",
			method: "computeInputDigest",
			description: "Compute canonical SHA-256 expected_input_digest for selection_start.",
			invocation: { kind: "direct" },
			parameters: [
				objParam("designrail/computeInputDigest", "input", "Approved selection input tuple.", () =>
					z.object({
						messageText: z.string(),
						baselineReceipt: jsonRecord,
						schemeSetReceipt: jsonRecord,
					}),
				),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/computeInputDigest:result",
				create: () => z.object({ ok: z.boolean(), expectedInputDigest: z.string() }),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/recordBinding",
			service: "designrail",
			namespace: "designrail",
			method: "recordBinding",
			description:
				"Append an ignorable non-surface plugin:designrail/binding record to a live session.",
			invocation: { kind: "direct" },
			parameters: [
				objParam("designrail/recordBinding", "input", "Session binding metadata.", () =>
					z.object({
						sessionId: z.string(),
						projectPath: z.string(),
						taskId: z.string(),
						presentationSha256: z.string().optional(),
					}),
				),
			],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/recordBinding:result",
				create: () =>
					z.object({
						ok: z.boolean(),
						seq: z.number().nullable(),
						type: z.string(),
						ignorable: z.boolean(),
						error: z.string().nullable(),
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
		{
			id: "dsh-designrail-backend#designrail/readBindings",
			service: "designrail",
			namespace: "designrail",
			method: "readBindings",
			description:
				"Read persisted plugin:designrail/binding records from a live or restored session.",
			invocation: { kind: "direct" },
			parameters: [strParam("designrail/readBindings", "sessionId", "Target DSH session ID.")],
			result: {
				mode: "strict",
				typeSymbol: "dsh-designrail-backend#designrail/readBindings:result",
				create: () =>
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
					}),
				jsonSchema: { type: "object", additionalProperties: true },
			},
		},
	],
};

const ZH = {
	review_repair: "设计智能体正在修改报告",
	review_recheck: "正在复核修订稿",
	review_initial: "初审意见与原稿摘要",
	review_attempted: "已尝试自动修订一次",
	review_unresolved: "仍需处理，请修改后重新提交新版本。",
	review_repaired: "修订稿复核通过",

	review_open: "独立复核",
	review_submit: "提交报告复核",
	review_cancel: "取消复核",
	review_refresh: "重新检查",
	review_ready: "等待提交",
	review_running: "正在复核",
	review_pass: "报告复核通过",
	review_revise: "需要修改",
	review_incomplete: "证据不足",
	review_cancelled: "复核已取消",
	review_failed: "复核失败",
	review_unavailable: "暂不可复核",
	review_stale: "报告或依据已变化",
	review_notice:
		"提交后，本会话中的用户原文、完整报告和任务证据将发送给已配置的独立复核模型。若退修，设计智能体将依据复核意见自动修改一次报告并重新送审。不会自动写入工程数据或批准方案。复核通过不代表工程放行。",
	review_preview: "报告预览",
	review_evidence: "复核依据",
	review_location: "问题位置",
	review_basis: "依据",
	review_difference: "差异",
	review_action: "建议",
	review_error: "错误",
	review_uncertain: "待核实",

	panel: "DesignRail",
	title: "DesignRail 工程工作台",
	subtitle: "R 阶段双插件 · 独立设计 Token · 只读恢复与契约门禁",
	inspectorTitle: "DesignRail 检查器",
	highContrast: "高对比度",
	compact: "紧凑密度",
	recoveryTitle: "项目只读恢复（不触发写盘 resume）",
	projectPath: "项目目录绝对路径",
	ping: "检查后端连接",
	recover: "只读恢复项目",
	decision_adopt: "已采纳校核依据，方案尚未批准",
	decision_presentationDigest: "新展示摘要",
	checkTitle: "专项校核",
	checkValue: "计算值",
	checkLimit: "专项判据",
	checkMax: "允许上限",
	checkMin: "要求下限",
	checkPass: "校核通过",
	checkFail: "校核未通过",
	checkUnknown: "校核结论待核实",
	checkMissing: "未提供",
	checkTrace: "查看原始数值与依据",
	checkCandidate: "候选方案",
	checkTargets: "需求与目标",
	checkSource: "专项结论引用",
	checkSession: "会话",
	check_eligible: "具备优选资格，需另行授权。",
	check_conditional: "仅可作条件性比较，仍需核实未确认的条件。",
	check_blocked: "暂不能进入优选。请核对未满足的要求，调整方案后重新校核。",
	check_unknown: "优选资格待核实，请查看最新方案。",
	target_satisfied: "满足",
	target_not_satisfied: "不满足",
	target_conflict: "证据冲突",
	target_unknown: "待核实",
	decision_confirm: "需求基线已确认",
	decision_review: "已提交方案评审 · 不代表通过",
	decision_analysis: "已确认用于分析",
	decision_authorize_selection: "已授权候选进入优选",
	decision_policy: "评价政策已确认",
	decision_selection: "选择已记录",
	decision_conditional: "条件性用途 · 不可正式放行",
	decision_formal: "正式用途",
	decision_evaluationDigest: "查看评价结果摘要",
	decision_receiptDigest: "查看回执摘要",
	decision_declined: "未提交决定",
	decision_unknown: "决定结果未核实，请读取项目状态",
	directionReceipt: "探索方向已暂存 · 未正式选型",
	directionDeclined: "已取消记录预览",
	directionPreview: "仅记录预览，未暂存方向",
	directionUnknown: "暂存结果未核实，请读取项目状态",
	directionDetails: "查看暂存回执",
	stagedDraft: "探索草稿已暂存",
	missingFields: "待补内容",
	savedDraft: "探索方案已保存 · 未正式确认",
	change_prepare: "需求原文已记录 · 等待整理",
	change_apply: "需求已录入 · 等待确认",
	change_revise: "探索方案已修订 · 未正式确认",
	change_impact: "影响分析完成 · 只读",
	change_declined: "已取消本次操作",
	change_failed: "操作未完成，请核对项目记录",
	noTasks: "当前项目暂无任务记录。",
	noPreviews: "当前项目暂无只读预览工件。",
	persistenceReady: "持久化就绪",
	persistenceMissing: "持久化未就绪",
	d52Title: "D5.1 / D5.2 资格、证据状态与条件选择风险",
	d52Empty: "恢复项目后在此展示候选资格、证据状态、选择范围与风险。",
	d52Elig_eligible: "可授权",
	d52Elig_conditional: "可授权条件比较，不能据此正式分解",
	d52Elig_blocked: "已阻断",
	d52Elig_unknown: "不可核实",
	d52Ev_verified: "已核验",
	d52Ev_estimate: "估算，未工程校核",
	d52Ev_qualitative: "定性判断，未工程校核",
	d52Ev_insufficient: "证据不足",
	d52Ev_failed: "专项校核失败",
	d52Ev_conflict: "证据冲突",
	d52Ev_unknown: "不可核实",
	d52SelConditional: "条件排名 · 不可正式分解",
	d52SelFormal: "正式排名 · 可正式分解",
	d52SelUnknown: "选择门禁不可核实",
	deliveryTitle: "交付文件与导出类型核验",
	exportOrdinary: "普通 JSON 导出（非受控报告）",
	exportData: "设计数据导出（非独立评审报告）",
	exportReviewPair: "评审配对导出（非受控评审结论）",
	exportControlled: "受控评审报告",
	reviewIncomplete: "评审证据不足",
	reviewOutdated: "评审已过期",
	reviewNoRunner: "评审执行器不可用",
	reviewPending: "评审未启动",
	reviewPairSha: "review_pair_sha256（64位小写十六进制）",
	snapshotSha: "snapshot_sha256（64位小写十六进制）",
	schemeSessionId: "方案会话 ID（session-...）",
	queryReviewEvidence: "只读核验送审依据",
	reviewUnverified: "无法仅凭文件核实独立复核结果",
	reviewRevise: "退修（受控评审要求修订）",
	reviewInterrupted: "中断（受控评审未完成）",
	reviewRejected: "拒认（路径或摘要校验失败）",
	attemptId: "评审尝试 ID",
	reportDigest: "delivery.md 摘要（sha256:...）",
	receiptDigest: "receipt.json 摘要（sha256:...）",
	checkDelivery: "核验交付文件",
	guardTitle: "写入参数自检（不授权、不写入）",
	operation: "操作类型",
	explicitApproval: "模拟已确认",
	selectIndex: "方向序号（select_index）",
	taskVersion: "期望任务版本",
	previewDigest: "preview_digest（64位小写十六进制）",
	validateWrite: "提交服务端门禁校验",
	bindingTitle: "会话非表面绑定记录（ignorable: true）",
	sessionId: "目标 DSH 会话",
	taskId: "任务 ID",
	presentationSha: "展示摘要 SHA-256（可选）",
	refreshSessions: "刷新会话",
	recordBinding: "写入绑定记录",
	readBindings: "读取绑定记录",
	bindingNodeTitle: "DesignRail 工程绑定",
	toolSummaryTitle: "DesignRail 脱敏工具摘要",
};

const EN = {
	review_repair: "Design agent revising report",
	review_recheck: "Reviewing revised report",
	review_initial: "Initial findings and original report digest",
	review_attempted: "One automatic revision attempted",
	review_unresolved: "Unresolved. Address the findings and submit a new version.",
	review_repaired: "Revised report passed review",

	review_open: "Independent review",
	review_submit: "Submit report for review",
	review_cancel: "Cancel review",
	review_refresh: "Refresh review",
	review_ready: "Ready to submit",
	review_running: "Review in progress",
	review_pass: "Report review passed",
	review_revise: "Revision required",
	review_incomplete: "Evidence incomplete",
	review_cancelled: "Review cancelled",
	review_failed: "Review failed",
	review_unavailable: "Review unavailable",
	review_stale: "Report or evidence changed",
	review_notice:
		"Submitting sends original user messages from this conversation, the complete report and task evidence to the configured independent review model. If revision is required, the design agent revises the report once and resubmits it. No automatic changes to engineering data or approvals. Passing review does not authorize engineering release.",
	review_preview: "Report preview",
	review_evidence: "Review evidence",
	review_location: "Location",
	review_basis: "Basis",
	review_difference: "Difference",
	review_action: "Action",
	review_error: "Error",
	review_uncertain: "Uncertain",

	panel: "DesignRail",
	title: "DesignRail Workbench",
	subtitle: "Phase R Dual-Plugin · Isolated Tokens · Read-only Recovery & Contract Gate",
	inspectorTitle: "DesignRail Inspector",
	highContrast: "High contrast",
	compact: "Compact",
	recoveryTitle: "Read-only Project Recovery (never calls write-capable resume)",
	projectPath: "Absolute project path",
	ping: "Ping Backend",
	recover: "Recover Read-only",
	decision_adopt: "Evidence adopted. Scheme not approved.",
	decision_presentationDigest: "Updated presentation digest",
	checkTitle: "Specialist check",
	checkValue: "Calculated value",
	checkLimit: "Specialist criterion",
	checkMax: "Maximum allowed",
	checkMin: "Minimum required",
	checkPass: "Check passed",
	checkFail: "Check failed",
	checkUnknown: "Verdict unverified",
	checkMissing: "Not provided",
	checkTrace: "View original values and sources",
	checkCandidate: "Candidate",
	checkTargets: "Requirement and targets",
	checkSource: "Specialist reference",
	checkSession: "Session",
	check_eligible: "Eligible for comparison. Separate authorization is required.",
	check_conditional: "Conditional comparison only. Verify the outstanding conditions.",
	check_blocked:
		"Blocked from comparison. Review unmet requirements, revise the design and check again.",
	check_unknown: "Eligibility unverified. Check the latest scheme.",
	target_satisfied: "Satisfied",
	target_not_satisfied: "Not satisfied",
	target_conflict: "Conflicting evidence",
	target_unknown: "Unverified",
	decision_confirm: "Requirements baseline confirmed",
	decision_review: "Submitted for review · Verdict pending",
	decision_analysis: "Confirmed for analysis",
	decision_authorize_selection: "Candidates authorized for comparison",
	decision_policy: "Evaluation policy confirmed",
	decision_selection: "Choice recorded",
	decision_conditional: "Conditional only · Not released",
	decision_formal: "Formal scope",
	decision_evaluationDigest: "View evaluation digest",
	decision_receiptDigest: "View receipt digest",
	decision_declined: "No decision submitted",
	decision_unknown: "Decision unverified. Check the project status.",
	directionReceipt: "Exploration draft staged · No formal selection",
	directionDeclined: "Preview cancelled",
	directionPreview: "Preview recorded without staging a direction",
	directionUnknown: "Staging unverified. Check the project status.",
	directionDetails: "View staging receipt",
	stagedDraft: "Exploration draft staged",
	missingFields: "Missing fields",
	savedDraft: "Exploratory design saved · Not approved",
	change_prepare: "Requirement text recorded · Draft pending",
	change_apply: "Requirement recorded · Confirmation pending",
	change_revise: "Exploratory design revised · Not approved",
	change_impact: "Impact checked · Read-only",
	change_declined: "Change cancelled",
	change_failed: "Operation incomplete · Check project records",
	noTasks: "No tasks recorded in this project yet.",
	noPreviews: "No read-only view artifacts found in this project yet.",
	persistenceReady: "Persistence ready",
	persistenceMissing: "Persistence not ready",
	d52Title: "D5.1 / D5.2 Eligibility, Evidence & Conditional Selection Risks",
	d52Empty:
		"Recover a project to inspect candidate eligibility, evidence status, selection scope, and risks.",
	d52Elig_eligible: "Eligible",
	d52Elig_conditional: "Conditional comparison only · No formal handoff",
	d52Elig_blocked: "Blocked",
	d52Elig_unknown: "Unverified",
	d52Ev_verified: "Verified",
	d52Ev_estimate: "Estimate (not verified)",
	d52Ev_qualitative: "Qualitative (not verified)",
	d52Ev_insufficient: "Insufficient evidence",
	d52Ev_failed: "Check failed",
	d52Ev_conflict: "Conflicting evidence",
	d52Ev_unknown: "Unverified",
	d52SelConditional: "Conditional ranking · No formal handoff",
	d52SelFormal: "Formal ranking · Handoff allowed",
	d52SelUnknown: "Selection gate unverified",
	deliveryTitle: "Delivery files and export classification",
	exportOrdinary: "Ordinary JSON export (not controlled report)",
	exportData: "Design data export (not controlled review report)",
	exportReviewPair: "Review-pair export (not controlled verdict)",
	exportControlled: "Controlled review report",
	reviewIncomplete: "Insufficient evidence",
	reviewOutdated: "Review outdated",
	reviewNoRunner: "Reviewer unavailable",
	reviewPending: "Review not started",
	reviewPairSha: "review_pair_sha256 (64 lowercase hex)",
	snapshotSha: "snapshot_sha256 (64 lowercase hex)",
	schemeSessionId: "Scheme session ID (session-...)",
	queryReviewEvidence: "Verify Review Evidence (Read-only)",
	reviewUnverified: "Files alone cannot verify independent review",
	reviewRevise: "Needs revision (controlled review)",
	reviewInterrupted: "Interrupted (controlled review incomplete)",
	reviewRejected: "Rejected (path or digest mismatch)",
	attemptId: "Review attempt ID",
	reportDigest: "delivery.md digest (sha256:...)",
	receiptDigest: "receipt.json digest (sha256:...)",
	checkDelivery: "Check delivery files",
	guardTitle: "Write parameter check only · No approval or write",
	operation: "Operation",
	explicitApproval: "Simulate approval",
	selectIndex: "select_index",
	taskVersion: "Expected task version",
	previewDigest: "preview_digest (64 lowercase hex)",
	validateWrite: "Validate Server Write Gate",
	bindingTitle: "Non-surface Session Binding (ignorable: true)",
	sessionId: "Target DSH session",
	taskId: "Task ID",
	presentationSha: "Presentation SHA-256 (optional)",
	refreshSessions: "Refresh sessions",
	recordBinding: "Append Binding",
	readBindings: "Read Bindings",
	bindingNodeTitle: "DesignRail Engineering Binding",
	toolSummaryTitle: "DesignRail Redacted Tool Summary",
};

function rootClasses(colorScheme, highContrast, compact) {
	const parts = [CSS.root];
	if (colorScheme === "dark") parts.push(CSS.rootDark);
	if (highContrast) parts.push(CSS.rootHighContrast);
	if (compact) parts.push(CSS.rootCompact);
	return parts.join(" ");
}

function exportKindLabel(cls, t) {
	const kind = cls?.exportKind;
	if (kind === "controlled_report") return t("exportControlled");
	if (kind === "data_export")
		return t("exportData") + (cls.revision != null ? " (v" + String(cls.revision) + ")" : "");
	if (kind === "review_pair_export") return t("exportReviewPair");
	return t("exportOrdinary");
}

function eligBadgeClass(elig) {
	if (elig === "eligible") return CSS.badgeOk;
	if (elig === "blocked") return CSS.badgeError;
	return CSS.badgeWarn;
}

function deliveryBadge(delivery, t) {
	const status = delivery?.status ? delivery.status : "unverified";
	if (status === "needs_revision" || status === "revise")
		return { cls: CSS.badgeWarn, label: t("reviewRevise") };
	if (status === "incomplete") return { cls: CSS.badgeWarn, label: t("reviewIncomplete") };
	if (status === "interrupted") return { cls: CSS.badgeWarn, label: t("reviewInterrupted") };
	if (status === "outdated") return { cls: CSS.badgeWarn, label: t("reviewOutdated") };
	if (status === "not_started") {
		return {
			cls: CSS.badgeWarn,
			label: delivery.runnerAvailable === false ? t("reviewNoRunner") : t("reviewPending"),
		};
	}
	if (status === "rejected") return { cls: CSS.badgeError, label: t("reviewRejected") };
	return { cls: CSS.badgeWarn, label: t("reviewUnverified") };
}

const bindingNodeDefinition = {
	kind: "designrail-binding",
	match: (event) => {
		if (event && event.type === BINDING_RECORD && event.ignorable === true) {
			return { id: "dr-binding-" + String(event.seq), role: "single" };
		}
		return null;
	},
	build: (_context, match) => {
		const data = match.event.data || {};
		return {
			kind: "designrail-binding",
			seq: match.event.seq,
			time: match.event.time,
			taskId: typeof data.taskId === "string" ? data.taskId : "unknown",
			projectPath: typeof data.projectPath === "string" ? data.projectPath : "",
			presentationSha256:
				typeof data.presentationSha256 === "string" ? data.presentationSha256 : null,
		};
	},
};

function WorkbenchIcon(props) {
	const size = props && typeof props.size === "number" ? props.size : 18;
	return h(
		"svg",
		{
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: "1.8",
			strokeLinecap: "round",
			strokeLinejoin: "round",
			"aria-hidden": "true",
		},
		h("rect", { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
		h("path", { d: "M3 10h18M9 10v10" }),
	);
}

function BindingNodeView(props) {
	const node = props?.node ? props.node : {};
	const label =
		props && typeof props.t === "function" ? props.t("bindingNodeTitle") : EN.bindingNodeTitle;
	return h(
		"div",
		{ className: CSS.bindingNode, "data-testid": "designrail-binding-node" },
		h("strong", null, label + " · " + (node.taskId || "unknown")),
		h(
			"span",
			null,
			"seq=" +
				String(node.seq) +
				" · ignorable=true · sha256=" +
				(node.presentationSha256 || "none"),
		),
	);
}

const stagedReceipt = z.object({
	ok: z.literal(true),
	code: z.literal("staged"),
	taskId: z.string().regex(/^dt-[0-9a-f]{16}$/),
	version: z.number().int().positive(),
	sessionId: z.string().regex(/^session-[0-9a-f]{16}$/),
	stagedDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
	selected: z.object({
		index: z.number().int().positive(),
		directionId: z.string().regex(/^dir-[0-9a-f]{32}$/),
		title: z.string().trim().min(1),
		mechanism: z.string().trim().min(1),
	}),
});

const changeBase = z.object({
	ok: z.literal(true),
	taskId: stagedReceipt.shape.taskId,
	version: stagedReceipt.shape.version,
});
const changeReceipt = z.union([
	changeBase.extend({
		action: z.literal("save"),
		code: stagedReceipt.shape.code,
		directionId: stagedReceipt.shape.selected.shape.directionId,
		stagedDigest: stagedReceipt.shape.stagedDigest,
		missing: z.array(z.string().min(1)).min(1),
		title: z.string().min(1).optional(),
	}),
	changeBase.extend({
		action: z.literal("save"),
		code: z.literal("saved"),
		candidateId: z.string().regex(/^candidate-[0-9a-f]{32}$/),
		revision: z.number().int().positive(),
		title: z.string().min(1),
	}),
	changeBase.extend({ action: z.literal("prepare"), sessionId: stagedReceipt.shape.sessionId }),
	changeBase.extend({ action: z.literal("apply"), presentationId: z.string().min(1) }),
	changeBase.extend({ action: z.literal("revise"), revision: z.number().int().positive() }),
	changeBase.extend({
		action: z.literal("impact"),
		impact: z.object({ hypothetical: z.boolean() }),
	}),
]);

const decisionBase = z.object({
	ok: z.literal(true),
	code: z.literal("recorded"),
	sessionId: z.string().regex(/^session-[0-9a-f]{16}$/),
	receiptDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
const candidateIds = z.array(z.string().trim().min(1)).min(1);
const numericText = z
	.string()
	.regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/)
	.nullable();
const specialistFacts = z.object({
	candidateName: z.string().trim().min(1),
	subject: z.string().nullable(),
	value: numericText,
	unit: z.string().nullable(),
	limit: numericText,
	limitUnit: z.string().nullable().optional(),
	direction: z.enum(["min", "max"]).nullable(),
	verdict: z.enum(["pass", "fail"]).nullable(),
	targets: z.array(
		z.object({
			id: z.string(),
			status: z.enum(["satisfied", "not_satisfied", "conflict"]).catch("unknown"),
		}),
	),
});
const decisionReceipt = z.union([
	decisionBase
		.omit({ receiptDigest: true })
		.extend({
			code: z.literal("adopted"),
			facts: specialistFacts.nullish(),
			host: z.literal("scheme"),
			action: z.literal("adopt"),
			revision: z.number().int().positive(),
			presentationDigest: decisionBase.shape.receiptDigest,
			eligibility: z.enum(["eligible", "conditional", "blocked"]).catch("unknown"),
			adoption: z.object({
				candidate_id: z.string().trim().min(1),
				requirement_ref: z.string().trim().min(1),
				conclusion: z.string().trim().min(1),
				targets: candidateIds.refine((ids) => new Set(ids).size === ids.length),
			}),
		})
		.refine(({ facts, adoption }) => {
			if (!facts) return true;
			const ids = new Set(facts.targets.map((t) => t.id));
			return (
				ids.size === facts.targets.length &&
				ids.size === adoption.targets.length &&
				adoption.targets.every((id) => ids.has(id))
			);
		}),
	decisionBase.extend({ host: z.literal("requirements"), action: z.literal("confirm") }),
	decisionBase.extend({
		host: z.literal("scheme"),
		action: z.enum(["review", "analysis"]),
		candidateIds,
	}),
	decisionBase.extend({
		host: z.literal("scheme"),
		action: z.literal("authorize_selection"),
		candidateIds: candidateIds.min(2).refine((ids) => new Set(ids).size === ids.length),
		scope: z.enum(["conditional", "formal"]).optional(),
	}),
	decisionBase.extend({
		host: z.literal("selection"),
		action: z.literal("policy"),
		scope: z.enum(["conditional", "formal"]),
	}),
	decisionBase.extend({
		host: z.literal("selection"),
		action: z.literal("selection"),
		scope: z.enum(["conditional", "formal"]),
		candidateIds: candidateIds.length(1),
	}),
]);

// Never round the bound or obscure which side of it the original value is on.
function displayValue(text, limit) {
	if (text == null || text.length <= 7) return text;
	const n = Number(text);
	if (!Number.isFinite(n) || n === 0 || Math.abs(n) > Number.MAX_SAFE_INTEGER) return text;
	const rounded = Number(Math.abs(n) < 0.01 ? n.toPrecision(3) : n.toFixed(3));
	if (
		limit != null &&
		(Math.sign(n - Number(limit)) !== Math.sign(rounded - Number(limit)) || n === Number(limit))
	)
		return text;
	if (rounded === n) return text;
	return "≈ " + String(rounded);
}

function AdoptionCard({ record, t, useTheme }) {
	const { adoption, eligibility, revision, sessionId, presentationDigest, facts } = record;
	const scheme = useTheme((s) => s.active.colorScheme);
	const limit = facts?.limit;
	const value = displayValue(facts?.value, limit);
	const label =
		facts?.direction === "max"
			? "checkMax"
			: facts?.direction === "min"
				? "checkMin"
				: "checkLimit";
	const measure = (n, unit) =>
		n == null ? t("checkMissing") : [n, unit].filter(Boolean).join(" ");
	const direction = facts?.direction === "max" ? "≤ " : facts?.direction === "min" ? "≥ " : "";
	const verdict = facts?.verdict;
	const metric = (title, n) => h("div", null, h("dt", null, t(title)), h("dd", null, n));
	const trace = (key, v) => h("div", null, h("dt", null, t(key)), h("dd", null, v));
	const targetRows = adoption.targets.map((id) => {
		const status = facts?.targets.find((x) => x.id === id)?.status ?? "unknown";
		return h("div", { key: id }, id, " · ", t("target_" + status));
	});
	return h(
		"section",
		{
			className: rootClasses(scheme, false, false) + " " + CSS.adoptionCard,
			"data-testid": "designrail-decision-receipt",
			"data-verdict": verdict ?? "unknown",
		},
		h(
			"header",
			null,
			h(
				"div",
				null,
				h("span", null, facts?.subject || t("checkTitle")),
				h("strong", null, facts?.candidateName || t("checkMissing")),
			),
			h(
				"b",
				null,
				t(verdict === "pass" ? "checkPass" : verdict === "fail" ? "checkFail" : "checkUnknown"),
			),
		),
		h(
			"dl",
			{ className: CSS.checkValues },
			metric("checkValue", measure(value, facts?.unit)),
			metric(label, (limit == null ? "" : direction) + measure(limit, facts?.limitUnit)),
		),
		h("div", { className: CSS.checkAction }, t("check_" + eligibility)),
		h("footer", null, t("decision_adopt"), " · v", revision),
		h(
			"details",
			null,
			h("summary", null, t("checkTrace")),
			h(
				"dl",
				null,
				trace("checkValue", measure(facts?.value, facts?.unit)),
				trace(
					"checkLimit",
					(facts?.limit == null ? "" : direction) + measure(facts?.limit, facts?.limitUnit),
				),
				trace("checkTargets", h(React.Fragment, null, adoption.requirement_ref, targetRows)),
				trace("checkCandidate", adoption.candidate_id),
				trace("checkSource", adoption.conclusion),
				trace("checkSession", sessionId),
				trace("decision_presentationDigest", presentationDigest),
			),
		),
	);
}

function ReviewTail({ turn, seq, useChat, t, useTheme, reviewSession, reviewReport }) {
	const latest = useChat(({ timeline }) => {
		const last = timeline.turnOrder.at(-1);
		if (last === turn.turn) return "current";
		return timeline.turnOrder.at(-2) === turn.turn && timeline.turns.get(last)?.status === "open"
			? "prior"
			: null;
	});
	return latest && turn.status === "closed" && reviewSession
		? h(ReviewCard, {
				key: reviewSession + ":" + seq,
				reviewReport,
				t,
				useTheme,
				prior: latest === "prior",
			})
		: null;
}

function ReviewCard({ reviewReport, t, useTheme, prior }) {
	const scheme = useTheme((s) => s.active.colorScheme);
	const [record, setRecord] = React.useState(null);
	const [expanded, setExpanded] = React.useState(false);
	const [busy, setBusy] = React.useState(false);
	const counter = React.useRef(0);
	const request = React.useCallback(
		async (action, version) => {
			const ticket = ++counter.current;
			if (action !== "inspect") setBusy(true);
			try {
				const result = await reviewReport(action, version);
				if (ticket !== counter.current) return;
				if (!result?.ok || (!result.value?.ok && result.value?.status === "pass"))
					throw new Error("review_failed");
				setRecord(result.value);
			} catch {
				if (ticket === counter.current) setRecord({ status: "failed" });
			} finally {
				if (ticket === counter.current) setBusy(false);
			}
		},
		[reviewReport],
	);
	React.useEffect(() => {
		void request("inspect");
		return () => {
			counter.current++;
		};
	}, [request]);
	React.useEffect(() => {
		if (record?.status !== "running" || busy) return;
		const timer = setTimeout(() => void request("inspect"), 1500);
		return () => clearTimeout(timer);
	}, [record, busy, request]);
	if (!record) return null;
	const { status, version } = record;
	const running = status === "running";
	if (prior && !running) return null;
	const attempted = record.repairAttempted === true || !!record.initialReview;
	const label =
		running && (record.phase === "repair" || record.phase === "recheck")
			? record.phase
			: status === "pass" && record.initialReview
				? "repaired"
				: status;
	const submit =
		(!attempted || status === "stale") &&
		(record.ok || status === "stale") &&
		version &&
		record.preview &&
		["ready", "cancelled", "failed", "incomplete", "revise", "stale"].includes(status);
	const renderFindings = (findings, testId) =>
		findings?.length
			? h(
					"ol",
					{ "data-testid": testId },
					findings.map((finding, i) =>
						h(
							"li",
							{ key: i },
							h("strong", null, t(finding.kind === "error" ? "review_error" : "review_uncertain")),
							["location", "basis", "difference", "action"].map((k) =>
								h("div", { key: k }, h("b", null, t("review_" + k) + " · "), finding[k]),
							),
						),
					),
				)
			: null;
	const button = (id, press) =>
		h(
			"button",
			{
				type: "button",
				className: id === "submit" ? CSS.button : CSS.buttonSecondary,
				disabled: busy,
				onClick: press,
				"data-testid": "designrail-review-" + id,
			},
			t("review_" + id),
		);
	return h(
		"section",
		{
			className: rootClasses(scheme, false, false) + " " + CSS.reviewCard,
			"data-testid": "designrail-review",
		},
		h(
			"div",
			{ className: CSS.cardHeader },
			h(
				"button",
				{
					type: "button",
					className: CSS.buttonSecondary,
					"aria-expanded": expanded,
					"data-testid": "designrail-review-open",
					onClick: () => setExpanded(!expanded),
				},
				t("review_open"),
			),
			h(
				"strong",
				{
					role: "status",
					"data-testid": "designrail-review-status",
					"data-status": status,
					"data-phase": running ? record.phase : undefined,
				},
				t("review_" + label),
			),
			running && version ? button("cancel", () => void request("cancel", version)) : null,
		),
		expanded
			? h(
					React.Fragment,
					null,
					record.preview
						? h(
								"details",
								{ open: true },
								h("summary", null, t("review_preview")),
								h("p", null, record.preview),
							)
						: null,
					record.summary ? h("p", null, record.summary) : null,
					record.error ? h("code", null, record.error) : null,
					renderFindings(record.findings, "designrail-review-findings"),
					record.initialReview
						? h(
								"details",
								{ "data-testid": "designrail-review-initial" },
								h("summary", null, t("review_initial")),
								h("p", null, record.initialReview.summary),
								renderFindings(record.initialReview.findings, "designrail-review-initial-findings"),
								h("code", null, record.initialReview.reportDigest),
							)
						: null,
					attempted && !running && status !== "stale"
						? h(
								"p",
								null,
								t("review_attempted"),
								status === "revise" || status === "incomplete"
									? " · " + t("review_unresolved")
									: null,
							)
						: null,
					record.reportDigest
						? h(
								"details",
								null,
								h("summary", null, t("review_evidence")),
								h("code", null, record.reportDigest),
								record.attemptId ? h("div", null, record.attemptId) : null,
								record.evidence?.map((item) =>
									h("div", { key: item.id }, item.source, " · ", h("code", null, item.sha256)),
								),
							)
						: null,
					h("p", { className: CSS.subtitle }, t("review_notice")),
					!running
						? h(
								"div",
								{ className: CSS.controls },
								submit ? button("submit", () => void request("submit", version)) : null,
								button("refresh", () => void request("inspect")),
							)
						: null,
				)
			: null,
	);
}

function EngineeringReceipts({ turn, useChat, t, useTheme }) {
	const results = useChat(
		(snapshot) =>
			snapshot.locations.getTurn(turn.turn).flatMap((key) => {
				const node = snapshot.nodes.get(key);
				const block = node?.kind === "tool-call" ? node.data.root : null;
				return block?.kind === "tool-result" &&
					["design_propose_directions", "design_review_pending", "design_exploration"].includes(
						block.call?.name,
					)
					? [block]
					: [];
			}),
		(a, b) => a.length === b.length && a.every((item, i) => item === b[i]),
	);
	return results.length
		? results.map((block) => h(EngineeringReceiptView, { block, t, useTheme, key: block.callId }))
		: null;
}

function EngineeringReceiptView({ block, t, useTheme }) {
	const status = (key) => h("span", null, t(key));
	const decision = block.call.name === "design_review_pending";
	const unavailable = status(decision ? "decision_unknown" : "directionUnknown");
	if (block.isError || block.content?.length !== 1 || block.content[0]?.type !== "text")
		return unavailable;
	let value;
	try {
		value = JSON.parse(block.content[0].text);
	} catch {
		return unavailable;
	}
	if (block.call.name === "design_exploration") {
		if (value?.ok === false && value.code === "change_declined") return status("change_declined");
		if (value?.ok === true && value.action === "inspect") return null;
		const valid = changeReceipt.safeParse(value);
		if (!valid.success) return status("change_failed");
		const record = valid.data;
		if (record.code === "staged")
			return h(
				"section",
				{ className: CSS.directionReceipt, "data-testid": "designrail-change-receipt" },
				h("strong", null, t("stagedDraft")),
				record.title ? h("div", null, record.title) : null,
				h("details", null, h("summary", null, t("missingFields")), record.missing.join(", ")),
				h("code", null, `${record.taskId} · v${record.version}`),
			);
		return h(
			"section",
			{ className: CSS.directionReceipt, "data-testid": "designrail-change-receipt" },
			h("strong", null, t(record.action === "save" ? "savedDraft" : "change_" + record.action)),
			record.action === "save" ? h("div", null, record.title + " · " + record.candidateId) : null,
			h("code", null, record.taskId + " · v" + record.version),
		);
	}
	if (decision) {
		if (value?.ok === false && value.code === "decision_declined")
			return status("decision_declined");
		const result = decisionReceipt.safeParse(value);
		if (!result.success) return unavailable;
		if (result.data.action === "adopt")
			return h(AdoptionCard, { record: result.data, t, useTheme });
		const { action, sessionId, scope, candidateIds, receiptDigest } = result.data;
		return h(
			"section",
			{ className: CSS.directionReceipt, "data-testid": "designrail-decision-receipt" },
			h("strong", null, t("decision_" + action)),
			scope ? h("div", null, t("decision_" + scope)) : null,
			candidateIds?.length ? h("div", null, candidateIds.join(" · ")) : null,
			h("code", null, sessionId),
			h(
				"details",
				null,
				h(
					"summary",
					null,
					t(action === "policy" ? "decision_evaluationDigest" : "decision_receiptDigest"),
				),
				h("code", null, receiptDigest),
			),
		);
	}
	if (value?.ok === false && value.code === "preview_declined") return status("directionDeclined");
	if (value?.ok === false && value.code === "preview_only") return status("directionPreview");
	const result = stagedReceipt.safeParse(value);
	if (!result.success) return unavailable;
	const { taskId, version, selected, stagedDigest } = result.data;
	return h(
		"section",
		{ className: CSS.directionReceipt, "data-testid": "designrail-direction-receipt" },
		h("strong", null, t("directionReceipt")),
		h("div", null, `#${selected.index} · ${selected.title}`),
		h("code", null, `${taskId} · v${version}`),
		h(
			"details",
			null,
			h("summary", null, t("directionDetails")),
			h("p", null, selected.mechanism),
			h("code", null, stagedDigest),
		),
	);
}

function RedactedToolSummaryView(props) {
	const t = props && typeof props.t === "function" ? props.t : (k) => EN[k] || k;
	const name = props?.call?.name ? props.call.name : "designrail_tool_summary";
	const failed = props && props.phase === "error";
	return h(
		"div",
		{ className: CSS.bindingNode, "data-testid": "designrail-tool-summary" },
		h("strong", null, t("toolSummaryTitle") + " · " + name),
		h(
			"span",
			{ className: failed ? CSS.badgeError : CSS.badgeInfo },
			failed ? "error" : "redacted",
		),
	);
}

function InspectorTab(props) {
	const state = props.useDr((s) => s);
	const colorScheme = props.useTheme((s) => s.active.colorScheme);
	const badge = deliveryBadge(state.deliveryResult?.delivery, props.t);
	return h(
		"div",
		{
			className:
				rootClasses(colorScheme, state.highContrast, state.compact) + " " + CSS.inspectorPane,
			"data-testid": "designrail-inspector",
			"data-color-scheme": colorScheme,
		},
		h("strong", null, props.t("inspectorTitle")),
		h("span", { className: badge.cls }, badge.label),
		h(
			"pre",
			{ className: CSS.mono },
			JSON.stringify(
				{
					rpcStatus: state.rpcStatus,
					compatible: state.recoverResult ? state.recoverResult.compatible : null,
					latestBinding:
						state.bindings.length > 0 ? state.bindings[state.bindings.length - 1] : null,
					guard: state.guardResult,
				},
				null,
				2,
			),
		),
	);
}

function WorkbenchPage(props) {
	const state = props.useDr((s) => s);
	const colorScheme = props.useTheme((s) => s.active.colorScheme);
	const t = props.t;

	const [projectPath, setProjectPath] = React.useState(state.projectPath);
	const [attemptId, setAttemptId] = React.useState("");
	const [reportDigest, setReportDigest] = React.useState("");
	const [receiptDigest, setReceiptDigest] = React.useState("");
	const [schemeSessionId, setSchemeSessionId] = React.useState("");
	const [reviewPairSha, setReviewPairSha] = React.useState("");
	const [snapshotSha, setSnapshotSha] = React.useState("");
	const [operation, setOperation] = React.useState("scheme_save_direction");
	const [explicitApproval, setExplicitApproval] = React.useState(false);
	const [selectIndex, setSelectIndex] = React.useState("1");
	const [taskVersion, setTaskVersion] = React.useState("0");
	const [previewDigest, setPreviewDigest] = React.useState("");
	const [sessionId, setSessionId] = React.useState("");
	const [taskId, setTaskId] = React.useState("task-phase-r");
	const [presentationSha, setPresentationSha] = React.useState("");

	const badge = deliveryBadge(state.deliveryResult?.delivery, t);
	const tasks =
		state.recoverResult?.tasks && Array.isArray(state.recoverResult.tasks.tasks)
			? state.recoverResult.tasks.tasks
			: [];
	const stagedSessions = new Set(
		(state.recoverResult?.hosts?.scheme?.sessions ?? [])
			.filter(({ status }) => status?.ok === true && status.has_staged === true)
			.map(({ sessionId }) => sessionId),
	);
	const persistenceReady = state.recoverResult?.tasks
		? state.recoverResult.tasks.persistence_ready === true
		: null;
	const d52 = state.recoverResult?.d52 ? state.recoverResult.d52 : null;
	const d52Candidates = d52 && Array.isArray(d52.candidates) ? d52.candidates : [];
	const d52Selections = d52 && Array.isArray(d52.selections) ? d52.selections : [];

	return h(
		"section",
		{
			className: rootClasses(colorScheme, state.highContrast, state.compact),
			"data-testid": "designrail-workbench",
			"data-color-scheme": colorScheme,
			"data-high-contrast": String(state.highContrast),
			"data-compact": String(state.compact),
			"aria-label": t("title"),
		},
		h(
			"header",
			{ className: CSS.header },
			h(
				"div",
				{ className: CSS.titleGroup },
				h("h1", { className: CSS.title }, t("title")),
				h("p", { className: CSS.subtitle }, t("subtitle")),
			),
			h(
				"div",
				{ className: CSS.controls },
				h(
					"button",
					{
						type: "button",
						className:
							CSS.buttonSecondary + (state.highContrast ? " " + CSS.buttonToggleActive : ""),
						"aria-pressed": state.highContrast,
						"data-testid": "btn-toggle-contrast",
						onClick: props.onToggleContrast,
					},
					t("highContrast"),
				),
				h(
					"button",
					{
						type: "button",
						className: CSS.buttonSecondary + (state.compact ? " " + CSS.buttonToggleActive : ""),
						"aria-pressed": state.compact,
						"data-testid": "btn-toggle-compact",
						onClick: props.onToggleCompact,
					},
					t("compact"),
				),
				h(
					"span",
					{
						className: state.rpcStatus === "connected" ? CSS.badgeOk : CSS.badgeWarn,
						"data-testid": "designrail-rpc-status",
					},
					"RPC: " + state.rpcStatus + " · theme=" + colorScheme,
				),
			),
		),
		state.error
			? h(
					"span",
					{ className: CSS.badgeError, role: "alert", "data-testid": "designrail-error" },
					state.error,
				)
			: null,
		h(
			"div",
			{ className: CSS.card },
			h(
				"div",
				{ className: CSS.cardHeader },
				h("h2", { className: CSS.cardTitle }, t("recoveryTitle")),
				persistenceReady === null
					? null
					: h(
							"span",
							{
								className: persistenceReady ? CSS.badgeOk : CSS.badgeWarn,
								"data-testid": "designrail-persistence-badge",
							},
							persistenceReady ? t("persistenceReady") : t("persistenceMissing"),
						),
			),
			h(
				"div",
				{ className: CSS.row },
				h("input", {
					className: CSS.input,
					"aria-label": t("projectPath"),
					value: projectPath,
					onChange: (e) => setProjectPath(e.target.value),
					placeholder: "/absolute/path/to/project",
				}),
				h(
					"button",
					{
						type: "button",
						className: CSS.button,
						"data-testid": "btn-ping",
						onClick: props.onPing,
					},
					t("ping"),
				),
				h(
					"button",
					{
						type: "button",
						className: CSS.buttonSecondary,
						"data-testid": "btn-recover",
						onClick: () => props.onRecover(projectPath),
					},
					t("recover"),
				),
			),
			state.recoverResult
				? h(
						"div",
						{ className: CSS.row },
						h(
							"span",
							{
								className: state.recoverResult.compatible ? CSS.badgeOk : CSS.badgeError,
								"data-testid": "designrail-version-badge",
							},
							"catalog_version=" +
								String(state.recoverResult.actualCatalogVersion || "missing") +
								" / expected=" +
								state.recoverResult.expectedCatalogVersion,
						),
						h(
							"span",
							{ className: CSS.badgeInfo },
							"pgid=" +
								String(state.recoverResult.teardown.pgid) +
								" reaped=" +
								String(state.recoverResult.teardown.groupReaped) +
								" scratchRemoved=" +
								String(state.recoverResult.teardown.scratchRemoved),
						),
					)
				: null,
			state.recoverResult
				? tasks.length === 0
					? h("p", { className: CSS.metaText }, t("noTasks"))
					: h(
							"table",
							{ className: CSS.table, "data-testid": "designrail-tasks-table" },
							h(
								"thead",
								null,
								h(
									"tr",
									null,
									h("th", null, "Task ID"),
									h("th", null, "Version"),
									h("th", null, "Title"),
								),
							),
							h(
								"tbody",
								null,
								tasks.map((row, idx) =>
									h(
										"tr",
										{ key: String(row.design_task_id || row.task_id || idx) },
										h("td", null, String(row.design_task_id || row.task_id || "-")),
										h(
											"td",
											null,
											row.version != null
												? "v" + String(row.version)
												: String(row.status || row.state || "-"),
										),
										h(
											"td",
											null,
											String(row.title || row.name || "-"),
											stagedSessions.has(row.workflows?.generation?.session_id)
												? h(
														"span",
														{ className: CSS.badgeInfo, "data-testid": "designrail-staged" },
														t("stagedDraft"),
													)
												: null,
											row.workflows?.generation?.mode === "exploratory" &&
												row.workflows.generation.design_ref &&
												row.workflows.generation.revision > 0
												? h(
														"span",
														{ className: CSS.badgeInfo, "data-testid": "designrail-saved" },
														t("savedDraft"),
													)
												: null,
										),
									),
								),
							),
						)
				: null,
			state.recoverResult
				? state.recoverResult.previews.length === 0
					? h("p", { className: CSS.metaText }, t("noPreviews"))
					: h(
							"pre",
							{ className: CSS.mono, "data-testid": "designrail-previews" },
							JSON.stringify(state.recoverResult.previews, null, 2),
						)
				: null,
		),
		h(
			"div",
			{ className: CSS.card, "data-testid": "designrail-d52-card" },
			h("h2", { className: CSS.cardTitle }, t("d52Title")),
			!d52 || (d52Candidates.length === 0 && d52Selections.length === 0)
				? h("p", { className: CSS.metaText }, t("d52Empty"))
				: null,
			d52Candidates.length > 0
				? h(
						"table",
						{ className: CSS.table, "data-testid": "designrail-d52-candidates" },
						h(
							"thead",
							null,
							h(
								"tr",
								null,
								h("th", null, "Candidate"),
								h("th", null, "Rev / Schema"),
								h("th", null, "Eligibility"),
								h("th", null, "Evidence & Status"),
							),
						),
						h(
							"tbody",
							null,
							d52Candidates.map((cand, idx) =>
								h(
									"tr",
									{ key: String(cand.candidateId || idx) },
									h("td", null, String(cand.name || cand.candidateId || "-")),
									h(
										"td",
										null,
										"r" + String(cand.revision ?? "-") + " / v" + String(cand.schemaVersion || "-"),
									),
									h(
										"td",
										null,
										h(
											"span",
											{ className: eligBadgeClass(cand.eligibility) },
											t("d52Elig_" + (cand.eligibility || "unknown")),
										),
									),
									h(
										"td",
										null,
										(Array.isArray(cand.requirements) ? cand.requirements : []).map((req, ridx) => {
											const evKey = "d52Ev_" + (req.evidenceStatus || "unknown");
											const val =
												req.value !== null
													? " " + String(req.value) + (req.unit ? " " + req.unit : "")
													: "";
											return h(
												"div",
												{ key: String(req.targetRef || req.requirementRef || ridx) },
												String(req.targetRef || req.requirementRef || "req") +
													": " +
													t(evKey) +
													" (numeric=" +
													String(req.numericStatus || "unknown") +
													", engineering=" +
													String(req.status || "unknown") +
													")" +
													val,
											);
										}),
									),
								),
							),
						),
					)
				: null,
			d52Selections.map((sel, idx) => {
				const cls = sel.formalHandoffAllowed
					? CSS.badgeOk
					: sel.gateConsistent
						? CSS.badgeWarn
						: CSS.badgeError;
				const label = sel.formalHandoffAllowed
					? t("d52SelFormal")
					: sel.selectionScope === "conditional" && sel.gateConsistent
						? t("d52SelConditional")
						: t("d52SelUnknown");
				return h(
					"div",
					{ key: String(sel.sessionId || idx), "data-testid": "designrail-d52-selection" },
					h(
						"div",
						{ className: CSS.row },
						h("span", { className: cls, "data-testid": "designrail-d52-selection-badge" }, label),
						h(
							"span",
							{ className: CSS.badgeInfo },
							"phase=" +
								String(sel.phase) +
								" · scope=" +
								String(sel.selectionScope) +
								" · gate=" +
								String(sel.selectionGate),
						),
					),
					Array.isArray(sel.risks) && sel.risks.length > 0
						? h(
								"ul",
								{ className: CSS.list, "data-testid": "designrail-d52-risks" },
								sel.risks.map((risk, ridx) => h("li", { key: String(ridx) }, risk)),
							)
						: null,
				);
			}),
		),
		h(
			"div",
			{ className: CSS.grid },
			h(
				"div",
				{ className: CSS.card },
				h(
					"div",
					{ className: CSS.cardHeader },
					h("h2", { className: CSS.cardTitle }, t("deliveryTitle")),
					h(
						"span",
						{ className: badge.cls, "data-testid": "designrail-review-badge" },
						badge.label,
					),
				),
				state.deliveryResult?.exportClassification
					? h(
							"span",
							{ className: CSS.badgeInfo, "data-testid": "designrail-export-kind" },
							exportKindLabel(state.deliveryResult.exportClassification, t),
						)
					: null,
				h(
					"div",
					{ className: CSS.row },
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("attemptId")),
						h("input", {
							className: CSS.input,
							value: attemptId,
							onChange: (e) => setAttemptId(e.target.value),
							placeholder: "review-001",
						}),
					),
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("reportDigest")),
						h("input", {
							className: CSS.input,
							value: reportDigest,
							onChange: (e) => setReportDigest(e.target.value),
							placeholder: "sha256:...",
						}),
					),
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("receiptDigest")),
						h("input", {
							className: CSS.input,
							value: receiptDigest,
							onChange: (e) => setReceiptDigest(e.target.value),
							placeholder: "sha256:...",
						}),
					),
				),
				h(
					"div",
					{ className: CSS.row },
					h(
						"button",
						{
							type: "button",
							className: CSS.buttonSecondary,
							"data-testid": "btn-check-delivery",
							onClick: () =>
								props.onCheckDelivery(projectPath, attemptId, reportDigest, receiptDigest),
						},
						t("checkDelivery"),
					),
				),
				h(
					"div",
					{ className: CSS.row },
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("schemeSessionId")),
						h("input", {
							className: CSS.input,
							value: schemeSessionId,
							onChange: (e) => setSchemeSessionId(e.target.value),
							placeholder: "session-0123456789abcdef",
						}),
					),
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("reviewPairSha")),
						h("input", {
							className: CSS.input,
							value: reviewPairSha,
							onChange: (e) => setReviewPairSha(e.target.value),
							placeholder: "64 lowercase hex",
						}),
					),
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("snapshotSha")),
						h("input", {
							className: CSS.input,
							value: snapshotSha,
							onChange: (e) => setSnapshotSha(e.target.value),
							placeholder: "64 lowercase hex",
						}),
					),
				),
				h(
					"div",
					{ className: CSS.row },
					h(
						"button",
						{
							type: "button",
							className: CSS.buttonSecondary,
							"data-testid": "btn-review-evidence",
							onClick: () =>
								props.onInspectReviewEvidence(
									projectPath,
									schemeSessionId,
									reviewPairSha,
									snapshotSha,
								),
						},
						t("queryReviewEvidence"),
					),
				),
				h(
					"pre",
					{ className: CSS.mono, "data-testid": "designrail-delivery-output" },
					JSON.stringify(
						{
							delivery: state.deliveryResult,
							reviewEvidence: state.reviewEvidenceResult,
						},
						null,
						2,
					),
				),
			),
			h(
				"div",
				{ className: CSS.card },
				h("h2", { className: CSS.cardTitle }, t("guardTitle")),
				h(
					"div",
					{ className: CSS.row },
					h(
						"label",
						{ className: CSS.fieldWide },
						h("span", { className: CSS.label }, t("operation")),
						h(
							"select",
							{
								className: CSS.select,
								value: operation,
								onChange: (e) => setOperation(e.target.value),
							},
							h("option", { value: "scheme_save_direction" }, "scheme_save_direction"),
							h("option", { value: "scheme_reject_decision" }, "scheme_reject_decision"),
							h("option", { value: "requirements_apply" }, "requirements_apply"),
							h("option", { value: "selection_start" }, "selection_start"),
						),
					),
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("selectIndex")),
						h("input", {
							className: CSS.input,
							value: selectIndex,
							onChange: (e) => setSelectIndex(e.target.value),
						}),
					),
					h(
						"label",
						{ className: CSS.field },
						h("span", { className: CSS.label }, t("taskVersion")),
						h("input", {
							className: CSS.input,
							value: taskVersion,
							onChange: (e) => setTaskVersion(e.target.value),
						}),
					),
				),
				h(
					"label",
					{ className: CSS.field },
					h("span", { className: CSS.label }, t("previewDigest")),
					h("input", {
						className: CSS.input,
						value: previewDigest,
						onChange: (e) => setPreviewDigest(e.target.value),
						placeholder: "64 lowercase hex characters",
					}),
				),
				h(
					"div",
					{ className: CSS.row },
					h(
						"label",
						{ className: CSS.checkboxLabel },
						h("input", {
							type: "checkbox",
							checked: explicitApproval,
							onChange: (e) => setExplicitApproval(e.target.checked),
						}),
						t("explicitApproval"),
					),
					h(
						"button",
						{
							type: "button",
							className: CSS.buttonSecondary,
							"data-testid": "btn-guard",
							onClick: () =>
								props.onValidateWrite({
									operation,
									explicitApproval,
									selectIndex: Number(selectIndex),
									expectedTaskVersion: Number(taskVersion),
									previewDigest: previewDigest.trim() || undefined,
								}),
						},
						t("validateWrite"),
					),
				),
				h(
					"pre",
					{ className: CSS.mono, "data-testid": "designrail-guard-output" },
					JSON.stringify(state.guardResult, null, 2),
				),
			),
		),
		h(
			"div",
			{ className: CSS.card },
			h("h2", { className: CSS.cardTitle }, t("bindingTitle")),
			h(
				"div",
				{ className: CSS.row },
				h(
					"label",
					{ className: CSS.field },
					h("span", { className: CSS.label }, t("sessionId")),
					h("input", {
						className: CSS.input,
						value: sessionId,
						list: "dr-loaded-sessions",
						onChange: (e) => setSessionId(e.target.value),
						placeholder: state.sessionIds[0] || "session-id",
					}),
					h(
						"datalist",
						{ id: "dr-loaded-sessions" },
						state.sessionIds.map((id) => h("option", { key: id, value: id })),
					),
				),
				h(
					"label",
					{ className: CSS.field },
					h("span", { className: CSS.label }, t("taskId")),
					h("input", {
						className: CSS.input,
						value: taskId,
						onChange: (e) => setTaskId(e.target.value),
					}),
				),
				h(
					"label",
					{ className: CSS.field },
					h("span", { className: CSS.label }, t("presentationSha")),
					h("input", {
						className: CSS.input,
						value: presentationSha,
						onChange: (e) => setPresentationSha(e.target.value),
					}),
				),
			),
			h(
				"div",
				{ className: CSS.row },
				h(
					"button",
					{
						type: "button",
						className: CSS.buttonSecondary,
						"data-testid": "btn-refresh-sessions",
						onClick: props.onRefreshSessions,
					},
					t("refreshSessions"),
				),
				h(
					"button",
					{
						type: "button",
						className: CSS.buttonSecondary,
						"data-testid": "btn-record-binding",
						onClick: () =>
							props.onRecordBinding({
								sessionId: sessionId.trim() || state.sessionIds[0] || "",
								projectPath: projectPath.trim(),
								taskId: taskId.trim(),
								presentationSha256: presentationSha.trim() || undefined,
							}),
					},
					t("recordBinding"),
				),
				h(
					"button",
					{
						type: "button",
						className: CSS.buttonSecondary,
						"data-testid": "btn-read-bindings",
						onClick: () => props.onReadBindings(sessionId.trim() || state.sessionIds[0] || ""),
					},
					t("readBindings"),
				),
			),
			h(
				"pre",
				{ className: CSS.mono, "data-testid": "designrail-output" },
				JSON.stringify(
					{
						ping: state.pingResult,
						sessionIds: state.sessionIds,
						bindings: state.bindings,
						guard: state.guardResult,
					},
					null,
					2,
				),
			),
		),
	);
}

const inject = ["slots", "locale", "remote", "theme", "sidebarRightTabs", "uiConversation"];

async function apply(ctx) {
	const unmountRemote = await ctx.remote.$mount(REMOTE_CONTRIBUTION);
	const ui = ctx.inject(
		["remote.designrail", "slots", "locale", "theme", "sidebarRightTabs", "uiConversation"],
		(scope) => {
			scope.effect(() => scope.locale.register(NS, { zh: ZH, en: EN }), "designrail: dictionaries");
			const t = scope.locale.bind(NS);

			const store = createSnapshotStore({
				rpcStatus: "mounted",
				highContrast: false,
				compact: false,
				projectPath: "",
				pingResult: null,
				recoverResult: null,
				deliveryResult: null,
				reviewEvidenceResult: null,
				guardResult: null,
				sessionIds: [],
				bindings: [],
				error: null,
			});

			const patch = (next) => store.set({ ...store.getSnapshot(), ...next });
			const errMsg = (res) =>
				res?.error ? String(res.error.message || res.error.code) : "RPC failed";

			const runPing = async () => {
				try {
					const res = await scope.remote.designrail.ping();
					if (res?.ok) patch({ rpcStatus: "connected", pingResult: res.value, error: null });
					else patch({ rpcStatus: "error", error: errMsg(res) });
				} catch (err) {
					patch({ rpcStatus: "error", error: err instanceof Error ? err.message : String(err) });
				}
			};

			const runRecover = async (projectPath) => {
				const clean = (projectPath || "").trim();
				if (!clean) {
					patch({ error: "Enter an absolute project directory path." });
					return;
				}
				try {
					const res = await scope.remote.designrail.recoverProject(clean);
					if (res?.ok) {
						patch({
							projectPath: clean,
							recoverResult: res.value,
							deliveryResult: {
								delivery: res.value.delivery,
								exportClassification: res.value.exportClassification,
							},
							error: null,
						});
					} else {
						patch({ error: errMsg(res) });
					}
				} catch (err) {
					patch({ error: err instanceof Error ? err.message : String(err) });
				}
			};

			const runCheckDelivery = async (projectPath, id, reportDigest, receiptDigest) => {
				const clean = (projectPath || "").trim();
				try {
					const delivery =
						id && reportDigest && receiptDigest
							? {
									id: id.trim(),
									reportPath: ".designrail/context/design-reviews/" + id.trim() + "/delivery.md",
									receiptPath: ".designrail/context/design-reviews/" + id.trim() + "/receipt.json",
									reportDigest: reportDigest.trim(),
									receiptDigest: receiptDigest.trim(),
								}
							: null;
					const res = await scope.remote.designrail.inspectDelivery({
						projectPath: clean,
						delivery,
					});
					if (res?.ok) patch({ deliveryResult: res.value, error: null });
					else patch({ error: errMsg(res) });
				} catch (err) {
					patch({ error: err instanceof Error ? err.message : String(err) });
				}
			};

			const runInspectReviewEvidence = async (projectPath, sid, pairSha, snapSha) => {
				try {
					const res = await scope.remote.designrail.inspectReviewEvidence({
						projectPath: (projectPath || "").trim(),
						sessionId: (sid || "").trim(),
						reviewPairSha256: (pairSha || "").trim(),
						snapshotSha256: (snapSha || "").trim(),
					});
					if (res?.ok) patch({ reviewEvidenceResult: res.value, error: null });
					else patch({ error: errMsg(res) });
				} catch (err) {
					patch({ error: err instanceof Error ? err.message : String(err) });
				}
			};

			const runValidateWrite = async (request) => {
				try {
					const res = await scope.remote.designrail.validateWrite(request);
					if (res?.ok) patch({ guardResult: res.value, error: null });
					else patch({ error: errMsg(res) });
				} catch (err) {
					patch({ error: err instanceof Error ? err.message : String(err) });
				}
			};

			const runRefreshSessions = async () => {
				try {
					const res = await scope.remote.designrail.listLoadedSessions();
					if (res?.ok) patch({ sessionIds: res.value.sessionIds, error: null });
					else patch({ error: errMsg(res) });
				} catch (err) {
					patch({ error: err instanceof Error ? err.message : String(err) });
				}
			};

			const runRecordBinding = async (input) => {
				if (!input.sessionId) {
					patch({ error: "Select or enter a loaded DSH session ID." });
					return;
				}
				try {
					const res = await scope.remote.designrail.recordBinding(input);
					if (res?.ok && res.value.ok) {
						await runReadBindings(input.sessionId);
					} else {
						patch({ error: res?.value?.error || errMsg(res) });
					}
				} catch (err) {
					patch({ error: err instanceof Error ? err.message : String(err) });
				}
			};

			const runReadBindings = async (sid) => {
				if (!sid) {
					patch({ error: "Select or enter a loaded DSH session ID." });
					return;
				}
				try {
					const res = await scope.remote.designrail.readBindings(sid);
					if (res?.ok && res.value.ok) {
						patch({ bindings: res.value.records, error: null });
					} else {
						patch({ error: res?.value?.error || errMsg(res) });
					}
				} catch (err) {
					patch({ error: err instanceof Error ? err.message : String(err) });
				}
			};

			const disposeTab = scope.sidebarRightTabs.register({
				id: INSPECTOR_ID,
				kind: INSPECTOR_KIND,
				priority: "builtin",
				title: () => t("inspectorTitle"),
			});

			scope.uiConversation.events.register(bindingNodeDefinition);

			const injected = {
				hooks: { dr: store },
				onPing: runPing,
				onRecover: runRecover,
				onCheckDelivery: runCheckDelivery,
				onInspectReviewEvidence: runInspectReviewEvidence,
				onValidateWrite: runValidateWrite,
				onRefreshSessions: runRefreshSessions,
				onRecordBinding: runRecordBinding,
				onReadBindings: runReadBindings,
				onToggleContrast: () => patch({ highContrast: !store.getSnapshot().highContrast }),
				onToggleCompact: () => patch({ compact: !store.getSnapshot().compact }),
			};

			const disposers = [
				disposeTab,
				scope.slots.inject("main", () =>
					scope.slots.register(
						{
							name: "main",
							key: PANEL_ID,
							locale: NS,
							inject: () => injected,
						},
						WorkbenchPage,
					),
				),
				scope.slots.inject("sidebar.panellist", () =>
					scope.slots.register(
						{
							name: "sidebar.panellist",
							id: PANEL_ID,
							order: 20,
							locale: NS,
							label: () => t("panel"),
						},
						WorkbenchIcon,
					),
				),
				scope.slots.inject("sidebar.right.pane.tab", () =>
					scope.slots.register(
						{
							name: "sidebar.right.pane.tab",
							key: INSPECTOR_ID,
							locale: NS,
							inject: () => injected,
						},
						InspectorTab,
					),
				),
				scope.slots.inject("conversation.chat.node", () =>
					scope.slots.register(
						{
							name: "conversation.chat.node",
							key: "designrail-binding",
							locale: NS,
						},
						BindingNodeView,
					),
				),
				scope.slots.inject("conversation.chat.turnTail", () =>
					scope.slots.register(
						{
							name: "conversation.chat.turnTail",
							id: "designrail.report-review",
							locale: NS,
							inject: (sessionId) => ({
								reviewSession: sessionId,
								reviewReport: (action, version) =>
									scope.remote.designrail.reviewReport({
										sessionId,
										action,
										...(version ? { version } : {}),
									}),
							}),
						},
						ReviewTail,
					),
				),
				scope.slots.inject("conversation.chat.turnTail", () =>
					scope.slots.register(
						{ name: "conversation.chat.turnTail", id: "designrail.direction-receipts", locale: NS },
						EngineeringReceipts,
					),
				),
				scope.slots.inject("tool.call.toolview", () =>
					scope.slots.register(
						{
							name: "tool.call.toolview",
							key: "designrail_tool_summary",
							locale: NS,
						},
						RedactedToolSummaryView,
					),
				),
				scope.on("connection/reset", () => {
					void runPing();
				}),
			];

			void runPing();
			void runRefreshSessions();

			return () => {
				for (const dispose of disposers) {
					if (typeof dispose === "function") dispose();
				}
			};
		},
	);

	try {
		await ui;
	} catch (err) {
		await ui.dispose();
		await unmountRemote();
		throw err;
	}

	return async () => {
		await ui.dispose();
		await unmountRemote();
	};
}

exports.inject = inject;
exports.apply = apply;
