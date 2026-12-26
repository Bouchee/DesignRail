# Backend

The package exports the Cordis entry point, the Typert host and remote bindings, and the plugin patch. The host supplies Typert, session-store and Zod. The backend validates requests, maintains session bindings and supervises a private MCP process group for each operation. Keep secrets and raw diagnostics off the browser. Missing service paths must fail before creating scratch files.

Register design_propose_directions for interactive local sessions with write access. Accept proposal content and an optional existing task ID with its current version. Preserve supplied conditions, assumptions, open questions and per-direction tradeoffs. Bind a replacement preview to the existing task and version. Bind the project and user text to the current session and turn. Ask separately before recording a preview and staging one frozen direction. Accept only explicit option selections. A refusal at the second step returns preview_only and keeps the approved preview. Never expose the private MCP write methods as tools.

The design_review_pending tool takes a host and optional engineering session ID. Only the DSH interaction can choose a decision or target. Recheck the frozen presentation and local authorization before committing. Return a minimal recorded outcome to the chat. A policy evaluation digest identifies the evaluation, not a selection receipt.

## Dedicated engineering profile

For a dedicated DSH profile, set the backend entry in that profile's cordis.patch.yml and restart the host.

```yaml
- id: dsh-designrail-backend
  config:
    engineeringOnly: true
- id: cua-runtime
  disabled: true
```

The second entry hides the agent-local computer-use tool in the DSH 0.4.0-alpha.1 web bundle. The guard also rejects calls to it when it remains visible. Check the actual tool list after a host upgrade. Verify that a general tool call is refused and that the user can still confirm a frozen record.

Omit the setting for a mixed profile. Mixed profiles allow general tools under the DSH sandbox and offer no protection from their direct writes to project files.

When enabled, only design_propose_directions, design_review_pending and design_exploration may execute via the DSH tool pipeline in this profile. The execution guard depends only on the tools service. Restrict inherited tools for existing and new agents once the interactive tools register. Local contributions can remain visible but still face the guard. Do not interpret shell text or model responses as permissions. This setting does not isolate the operating system, other hosts, direct filesystem access, or trusted plugin code.

## Specialist evidence adoption

Only an engineering-only profile may offer adoption for a formal frozen scheme. Group the cited scoped conclusions by candidate, requirement and conclusion, excluding targets already bound. Do not infer the domain verdict. No adoption data or approval flag comes from model arguments.

Use a separate supervised MCP connection for the selected group. Enable form elicitation only on that connection. Require a single user-controlled Boolean decision on the complete server message. The title is display metadata. A rejected, aborted, timed out or obsolete form cannot grant approval. The service checks the original presentation and evidence when deciding.

After acceptance, read back the next frozen presentation through the ordinary connection. Check its digest against the decision context and each new target binding before reporting adoption. Carry the candidate eligibility supplied by the service. Adoption does not commit the scheme or authorize selection.

Project adoption facts only from the verified replacement presentation. Match the candidate, requirement, conclusion and each bound target. Reject missing bindings or inconsistent facts. Keep the original numeric tokens for measurements and limits. Use criterion.limit before criterion.value and preserve the criterion unit. Report the specialist verdict, target statuses and candidate eligibility separately. Do not copy prompts or the full report into the receipt.

## Exploration changes

In the dedicated profile, design_exploration reads task summaries and the exploratory draft contract. The model supplies content. The host owns the current user message, project, approval and version checks. Confirm each mutation against the displayed project, task, version and payload. Use scheme_check_direction before asking to save. A failed check cannot authorize or commit changes. Recheck the frozen direction and submit the approved input through scheme_save_direction. Bind completion to one displayed staged direction. Require directionId from inspect when more than one is staged. Recheck that identity and both digests after approval. Keep the original preview separate from the current candidate. Show the proposed name and operating principle when present. Verify the committed candidate by ID in the full scheme set. Read its name from the saved document. Check expected_revision against the scheme set. Check the candidate revision against its own receipt. Preserve other staged drafts. A partial save returns staged with its actual task version, staged digest and missing fields. An unchanged partial submission returns the existing receipt without another prompt. Use inspect with taskId to recover the preview summary, status and digest. Use the existing requirements and revision operations. Report partial progress on failure. Never equate an exploratory save with formal approval.

For invalid_design, return only structured issue codes and field paths from a valid issue array. Omit raw service messages, including truncated JSON.

An applied requirement is pending confirmation. When the task has no saved design, return its identifiers and mark impact unavailable. Read requirement statements from the current verified presentation on inspect.

Discuss new conditions without changing records. Approved changes to requirements preserve the original drafts. Read staged directions and their digests from the scoped scheme_tasks result. Recheck the selected draft against the current basis before continuing. The retire action lists all active drafts of the preview. It requires an explicit decision on the current project, version and complete list. Keep the historical drafts. After retirement, a replacement preview can use the same task ID with the updated version. Never discard a staged choice automatically.

For invalid_arguments, expose only validated path and rule pairs. Handle both the single requirement diagnostic and the list returned for scheme drafts.

Return pending questions with their IDs on apply and inspect, even when there are no requirement statements yet.

## Independent report review

Enable the dedicated engineering profile. Install the full Skill distribution separately from the private MCP service.
Run `npm ci --prefix "<root>/design-review" --include=dev --include=optional --ignore-scripts`.
The reviewer uses the installed OpenAI Agents SDK and its Node dependencies.

Set these variables only in the trusted DSH host environment. Do not put credentials in the project or browser.

- `DESIGNRAIL_REVIEW_ROOT` is the canonical absolute installation root containing design-review and distribution/active-skills.json.
- `DESIGNRAIL_REVIEW_BASE_URL` is the HTTPS Responses API base URL.
- `DESIGNRAIL_REVIEW_MODEL` selects the independent review model.
- `DESIGNRAIL_REVIEW_API_KEY` authenticates the host. The supervisor excludes all four variables from private MCP subprocesses.

Use Independent review on the latest completed conversation turn. Inspect the report preview before submitting.
Submission invokes design-review/agents-sdk.mjs with public user messages, the complete final answer and verified project evidence.
Only the host selects the installation, model, session records, and project evidence. The reviewer can read supplied evidence and submit a verdict.
Ordinary conversation does not automatically send another request. The review does not confirm requirements or release a design.

The RPC designrail/reviewReport accepts sessionId, action and the inspected version for submit and cancel.
Inspect rebuilds the input. A changed report or evidence invalidates the previous verdict.
Resubmit after revising. Inspect returns the existing pass for the same version. Cancellation invalidates late results.
The host storage domain designrail_reviews owns the latest attempt per local session and project.
Project files and client-provided receipts cannot establish a pass. Missing bindings limit a pass to incomplete.
Test review-service, review-input and review-engine with DESIGNRAIL_REVIEW_ROOT set. Verify reload with a separate host process.

## One report correction

Only an independent revise verdict starts a correction in the same local DSH conversation.
Treat the findings as plugin feedback. They cannot grant a user decision.
Disable tools during the correction and require a complete new public answer.
Keep the original public task, project identity and evidence. Reject intervening changes.
Review the replacement once. Keep the first findings and both report digests.
Never auto-repair an incomplete, interrupted or failed review. Do not replay a consumed repair on reload.

## 暂存、变更与报告复核

- 记录新条件可与暂存并存。prepare 已完成但绑定失败时，核对同项目、同任务的工具回执，再获批准只补绑定。apply 成功后分析中断只重试 impact。没有可核验的回执时不得声称已恢复。
- inspect 返回各方向依据与当前需求的差异。继续保存须绑定当前任务版本、原预览、选中方向的原稿和本次需求快照。一个方向的决定不延伸到其他方向。user_input 保留原对象、量、单位和限定语，只供探索使用。
- impact 在预览和暂存阶段返回 discussion 和空 findings。对已保存候选，只有候选本地设计参数变动且原值可核对时才可将影响限定在该候选。共享工况、来源缺失和冲突需要复核。
- 独立复核核对工具关联的原预览、其余备选、待确认项、暂存与已保存方向及当前依据。送审期间变化或历史缺失时拒绝沿用此前结果。复核无工程写权限。
