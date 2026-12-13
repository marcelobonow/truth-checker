# Workflow

- Expects the agent to take a hands-on, direct approach to security auditing of live/third-party systems (probe the deployed app, pull the anon key, read the schema) rather than stopping at read-only guidance or a checklist. Confidence: 0.6
- On large-repo reviews and multi-bug fixes, expects the agent to exploit its full context: read the entire codebase rather than sample it, and fan out sub-agents in parallel for independent chunks (e.g., separate file clusters for review, one sub-agent per bug for fixes) instead of working serially; after parallel fixes, expects a cross-check for conflicts between fixes and new bugs, iterating until none remain before reporting completion. Confidence: 0.75
