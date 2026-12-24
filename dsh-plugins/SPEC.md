# DesignRail plugins for DeepSeek Harness

This Node workspace is independent of the Bun application. Build each plugin from this directory. DSH provides the backend peer dependencies and the frontend module loader. The host owns project access and session records. The backend owns private MCP subprocesses and validates engineering decisions. Keep engineering rules in design-agent. Never put service credentials, per-user profiles, installed distributions or local interpreters in Git.

Use DSH 0.4.0-alpha.1 and a design-agent distribution with MCP catalog 2.8.0 with its Python dependencies installed. Set these absolute paths in the environment of the test process and the DSH host before startup.

```sh
export DESIGNRAIL_MCP_PYTHON=/absolute/path/to/venv/bin/python
export DESIGNRAIL_MCP_SERVER_PY=/absolute/path/to/distribution/design-mcp/server.py
npm run build
npm run check
npm test
```

Run `npm pack` in each package directory after building. Install the backend and frontend archives into the same DSH profile. The test suite uses the distribution's replay example. The generated client bundle is packaged but excluded from Git.
