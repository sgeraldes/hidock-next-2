# HiDock transcripts in Claude Code, Codex, and OpenCode

HiDock Next exposes its local library and transcription queue over MCP while the app or its background backend is running. All clients use the same running instance and queue. Keep one instance open while jobs run.

## Set up a private client session

Use a local model endpoint with tool calling for sessions that read transcripts. Configure it as the session's model, disable telemetry and tool-result or conversation logging, and keep the base URL on loopback. The MCP connection is local, but the client passes tool results to its selected model. A hosted model, remote session, or shared session can receive the transcript.

To submit audio from an agent, select **Remote Worker** in HiDock and pair a Model Host you control. Use HTTPS for a host outside loopback and select **Model Host** or a local speaker engine. HiDock uses this configured pipeline, saves the text and speaker turns, and skips automatic enrichment and public-provider fallback for these jobs. Use Model Host on loopback to keep processing on the same machine. You can read existing transcripts regardless of the current ASR configuration.

Install Node.js 22 or later. The installed bridge is at **resources/hidock-agent-mcp.mjs** inside the HiDock Next installation directory. The source copy is [apps/electron/scripts/hidock-agent-mcp.mjs](../apps/electron/scripts/hidock-agent-mcp.mjs) for development.

The examples use the standard Windows installation path. Set **HIDOCK_AGENT_PROFILE** to the absolute active profile directory containing **brain.json**. On existing Windows installations the default is **%APPDATA%\hidock-universal-knowledge-hub**. A fresh install or isolated development profile may use a different directory. Use an absolute path for Node in the examples if your client cannot resolve it on PATH.

The bridge finds the current app endpoint in the profile, checks the app's identity, and authenticates over loopback. Keep the profile private. The client configuration only needs the bridge path and optional profile directory.

### Claude Code

Use this MCP configuration with **claude --mcp-config <config-file> --strict-mcp-config** for a dedicated session. For a trusted project you can also put it in that project's **.mcp.json** and approve **hidock** when Claude Code prompts. Use **--no-session-persistence** in print mode for a private noninteractive session and route inference to an on-machine Messages-compatible endpoint using **ANTHROPIC_BASE_URL**.

~~~json
{
  "mcpServers": {
    "hidock": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/Users/YOU/AppData/Local/Programs/hidock-next/resources/hidock-agent-mcp.mjs"],
      "env": {
        "HIDOCK_AGENT_PROFILE": "C:/Users/YOU/AppData/Roaming/hidock-universal-knowledge-hub"
      }
    }
  }
}
~~~

Open **/mcp** to check the connection. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)

For example, with an already installed tool-capable Ollama model, run from a separate PowerShell session with no provider credentials. Replace the placeholder with the name of a model installed on this machine. Set **CLAUDE_CONFIG_DIR** to a private disposable directory, keep the terminal output private, and close the session afterward.

~~~powershell
$env:ANTHROPIC_BASE_URL = 'http://127.0.0.1:11434'
$env:ANTHROPIC_API_KEY = [guid]::NewGuid().ToString()
$env:DISABLE_NONESSENTIAL_TRAFFIC = '1'
$env:ENABLE_TOOL_SEARCH = 'false'
claude --bare --strict-mcp-config --mcp-config .\hidock-mcp.json --no-session-persistence --allowed-tools 'mcp__hidock__*' --model '<installed-model>' -p '<prompt>'
~~~

Use an installed model with a context window large enough for your transcript. [Ollama with Claude Code](https://docs.ollama.com/integrations/claude-code)

### Codex

Add this table to **config.toml** in your private Codex profile. Use a local model provider whose Responses endpoint supports Codex's MCP tool namespaces. Run **codex exec --ephemeral** for a private noninteractive session.

~~~toml
[mcp_servers.hidock]
command = "node"
args = ["C:/Users/YOU/AppData/Local/Programs/hidock-next/resources/hidock-agent-mcp.mjs"]
env = { HIDOCK_AGENT_PROFILE = "C:/Users/YOU/AppData/Roaming/hidock-universal-knowledge-hub" }
~~~

Open **/mcp** in a local Codex session to check the connection. **codex mcp list** shows the configured servers. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

In the same dedicated Codex config, put the top-level keys before any tables and add these provider and telemetry settings. Choose the model name served by your loopback endpoint. Set **CODEX_HOME** to that dedicated profile directory and launch **codex exec --ephemeral**. The named environment variable supplies the local gateway's credential when needed.

~~~toml
model = "<installed-model>"
model_provider = "hidock-local"
web_search = "disabled"

[model_providers.hidock-local]
name = "Local inference"
base_url = "http://127.0.0.1:1234/v1"
wire_api = "responses"
env_key = "LOCAL_LLM_KEY"

[analytics]
enabled = false

[otel]
exporter = "none"
log_exporter = "none"
metrics_exporter = "none"
trace_exporter = "none"
log_user_prompt = false
~~~

A Responses API-compatible endpoint must also handle **namespace** tools and return a function call with its namespace. A connection listed by **codex mcp list** only verifies configuration. Confirm an actual HiDock tool call with synthetic data before using private recordings. [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)

If you want to preapprove a tool for noninteractive use, set its **approval_mode** in that dedicated profile. For example, **[mcp_servers.hidock.tools.read_transcript]** with **approval_mode = "approve"** approves transcript reads. Apply preapproval only to the operations you intend the agent to run without a prompt.

### OpenCode

Add **hidock** under **mcp.servers** in your private OpenCode v2 configuration. Select a tool-capable model on an on-machine provider. OpenCode v1 put server names directly under **mcp**.

~~~json
{
  "mcp": {
    "servers": {
      "hidock": {
        "type": "local",
        "command": ["node", "C:/Users/YOU/AppData/Local/Programs/hidock-next/resources/hidock-agent-mcp.mjs"],
        "codemode": false,
        "environment": {
          "HIDOCK_AGENT_PROFILE": "C:/Users/YOU/AppData/Roaming/hidock-universal-knowledge-hub"
        }
      }
    }
  }
}
~~~

Run **opencode mcp list** to check the connection. OpenCode's session history can include tool results. Use a private, disposable config and data directory for sensitive work. [OpenCode MCP configuration](https://opencode.ai/docs/mcp-servers/) · [OpenCode model providers](https://opencode.ai/docs/providers/)

For example, add the following top-level keys alongside **mcp** to select an installed Ollama model through the local OpenAI-compatible interface. Set **OPENCODE_CONFIG** to the private config file, use private disposable directories for **XDG_CONFIG_HOME**, **XDG_DATA_HOME**, **XDG_STATE_HOME**, and **XDG_CACHE_HOME**, then launch **opencode --standalone run**. Keep telemetry and debug logs disabled in the client and model server.

~~~json
{
  "model": "hidock-local/local",
  "providers": {
    "hidock-local": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:11434/v1"
      },
      "models": {
        "local": { "modelID": "<installed-model>", "toolCall": true }
      }
    }
  }
}
~~~

Close the standalone session and remove its dedicated state directory after use if local retention is unwanted. [OpenCode provider configuration](https://opencode.ai/docs/providers/)

## Search, read, and transcribe

| Tool | How to use it |
| --- | --- |
| **search_recordings** | Supply a filename search term in **query** and optionally **limit**. The results include **recordingId** and whether a transcript is available. |
| **read_transcript** | Pass **recordingId** to retrieve the stored transcript. Each segment carries its text, speaker label, start time and end time where known. Use **part** and **cursor** to page through longer recordings. |
| **request_transcription** | Pass **recordingId** for a library recording. For a loose audio file, copy it into **agent-audio** inside the HiDock profile and pass its basename as **filename**. Create the folder if needed. Use a regular supported audio file of at most 128 MiB. A unique **requestId** lets you safely retry the same request. |
| **get_transcription_status** | Pass the returned **recordingId**. After a job completes and **hasTranscript** is true, call **read_transcript**. A completed job without transcript may represent audio with no speech. |

If the bridge reports **Open HiDock Next for the configured profile and retry**, start the app, verify **HIDOCK_AGENT_PROFILE**, and reconnect the MCP server. If the queue is paused, resume it in HiDock. If the app reports that a device recording must be downloaded, download it in HiDock before submitting the request. In each case retry with the original request ID.

### Read a long transcript

For a small transcript, omit **part** to receive the text and segments together. If the response has **paged: true**, select the part you need. You can select a part on the first call if you already know the recording is long.

- With **part: "text"**, concatenate the **text** fragments in page order to recover the exact transcript. **textOffset** reports the zero-based UTF-16 position of each fragment.
- With **part: "segments"**, each page returns **segments** in recording order. When a turn spans several entries, concatenate its **speaker** and **text** fragments separately using **index**, **speakerOffset**, and **textOffset**. The offsets are zero-based UTF-16 positions within that turn. **start** and **end** stay the same across the turn's fragments, and **segmentComplete** marks its last fragment. Missing speaker labels and times appear as **null**.

Use **nextCursor** as **cursor** in your next call with the same **recordingId** and **part**. Stop when **nextCursor** is **null**. If HiDock reports that the transcript changed, discard the partial result and restart that part without a cursor.

## Implementation and verification

The MCP endpoint extends Electron's authenticated Brain server. Electron owns library visibility, persisted transcript reads and the durable transcription queue. The existing backend CLI is a REST lifecycle client for inventory, targeted queue submission and status. The storage marketplace plugin and its **hidock** CLI browse and download over USB. Model Host supplies compute to HiDock. The MCP bridge preserves these roles and uses Electron's ingestion and configured ASR pipeline for new requests.

**verify-agent-transcript-clients.mjs** exercises a native CLI, its MCP bridge and the running HiDock endpoint through a loopback model protocol fixture. Use a disposable HiDock profile marked with an empty **.hidock-agent-acceptance** file. Seed a library recording with a known speaker and timed transcript text, stage one synthetic spoken WAV per client, then run this command for **claude**, **codex**, and **opencode** in sequence.

~~~text
node apps/electron/scripts/verify-agent-transcript-clients.mjs <client> <profile> <filename-search> <text-marker> <staged-wav> <client-executable> [installed-bridge]
~~~

The fixture serves tool calls to the CLI and checks the resulting MCP data in memory. Its output reports the stages reached, final pass status, and the number of private client state and log files containing the synthetic marker. It removes the disposable client directory afterward. On Windows, Claude Code 2.1.358 and Codex CLI 0.180.0 recorded no raw marker in their test state. OpenCode 2.6.7 stored the marker in one local session state file even with its standalone server. The scan found zero marker-bearing logs for all three clients. Keep OpenCode work in a disposable profile when that retention matters.
