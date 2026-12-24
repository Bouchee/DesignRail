# Backend

The package exports the Cordis entry point, the Typert host and remote bindings, and the plugin patch. The host supplies Typert, session-store and Zod. The backend validates requests, maintains session bindings and supervises a private MCP process group for each operation. Keep secrets and raw diagnostics off the browser. Missing service paths must fail before creating scratch files.

Register design_propose_directions for interactive local sessions with write access. Accept only proposal content from the model. Bind the project and user text to the current session and turn. Ask separately before recording a preview and staging one frozen direction. Accept only explicit option selections. A refusal at the second step keeps the approved preview. Never expose the private MCP write methods as tools.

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

When enabled, only design_propose_directions and design_review_pending may execute via the DSH tool pipeline in this profile. The execution guard depends only on the tools service. Restrict inherited tools for existing and new agents once the interactive tools register. Local contributions can remain visible but still face the guard. Do not interpret shell text or model responses as permissions. This setting does not isolate the operating system, other hosts, direct filesystem access, or trusted plugin code.
