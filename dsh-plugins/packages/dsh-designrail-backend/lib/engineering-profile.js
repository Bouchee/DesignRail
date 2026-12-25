export const proposalTool = "design_propose_directions";
export const decisionTool = "design_review_pending";

export const explorationTool = "design_exploration";
const allow = [proposalTool, decisionTool, explorationTool];

// Guard dispatch even while the interactive tools are unavailable.
export function guardEngineeringProfile(ctx) {
	ctx.inject(["tools"], (scope) => {
		scope.tools.guard(({ name }) =>
			allow.includes(name) ? undefined : "This profile only permits DesignRail engineering tools.",
		);
	});
}

export function restrictEngineeringAgents(ctx) {
	const masks = new Map();
	function attach(agent) {
		if (!masks.has(agent)) masks.set(agent, agent.ctx.tools.restrict({ allow }));
	}
	ctx.effect(
		() => () => {
			for (const lift of masks.values()) lift();
			masks.clear();
		},
		"designrail: release engineering tool restrictions",
	);
	for (const agent of ctx.agents.list()) attach(agent);
	ctx.on("agent/created", ({ agent }) => {
		attach(agent);
	});
	ctx.on("agent/disposed", ({ agent }) => {
		masks.get(agent)?.();
		masks.delete(agent);
	});
}
