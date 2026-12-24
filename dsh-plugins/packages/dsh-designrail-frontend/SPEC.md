# Frontend

The host loads the plugin through the package entry point and the generated client export. The client uses DSH slots, scoped styles and the backend's remote API. It must not start MCP processes, access private project storage or supply engineering verdicts. Edit src/client and regenerate lib/client.js from the plugin workspace.
