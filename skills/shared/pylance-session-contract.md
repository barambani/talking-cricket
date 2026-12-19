# Python diagnostic evidence

Use this reference when verifying Python source or analysis configuration under a project policy that specifies the analysis engine. It does not impose an editor on other repositories.

Record the actual workspace, active engine, interpreter, configuration, affected files and callers. Match the precise revision and final edit to complete file and workspace reports. Include diagnostic severities, coverage and completion evidence.

Where the required engine is Pylance, require results from the active Pylance workspace. Output from another checker may be useful evidence but cannot satisfy an engine-specific requirement. A disconnected engine, empty inactive session, stale copy, truncated report or partial scope cannot establish a pass.

Preserve existing configuration and interpreter selection. If evidence is unavailable, state exactly what remains unverified. Keep independent review work moving. A review does not authorise changing an editor, launching services or installing tools.
