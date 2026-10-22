import { For } from "solid-js"
import { createStore } from "solid-js/store"
import { DataProvider } from "../context/data"
import { ToolDisplay } from "../tools/tool-renderer"
import { ToolErrorCard } from "./tool-error-card"

const docs = `### Overview
Tool call failure summary styled like a tool trigger.

### API
- Required: \`tool\` (tool id, e.g. patch, shell)
- Required: \`error\` (error string)

### Behavior
- Collapsible; click header to expand/collapse.
`

const samples: { tool: string; error: string; subtitle?: string; defaultOpen?: boolean }[] = [
  {
    tool: "shell",
    subtitle: "sleep 30",
    error: "Tool execution interrupted",
  },
  {
    tool: "shell",
    subtitle: "sleep 30",
    error: "Tool execution interrupted",
    defaultOpen: true,
  },
  {
    tool: "patch",
    error:
      "patch verification failed: Failed to find expected lines in packages/session-ui/src/timeline/session-timeline.tsx",
  },
  {
    tool: "shell",
    error: "shell Command failed: exit code 1: bun test src/timeline",
  },
  {
    tool: "read",
    error:
      "read File not found: /Users/davidhill/Documents/Local/opencode/packages/ui/src/components/does-not-exist.tsx",
  },
  {
    tool: "glob",
    error: "glob Pattern error: Invalid glob pattern: **/*[",
  },
  {
    tool: "grep",
    error: "grep Regex error: Invalid regular expression: (unterminated group",
  },
  {
    tool: "webfetch",
    error: "webfetch Request failed: 502 Bad Gateway",
  },
  {
    tool: "websearch",
    error: "websearch Rate limited: Please try again in 30 seconds",
  },
  {
    tool: "question",
    error: "question Dismissed: user dismissed this question",
  },
]

export default {
  title: "OpenCode/Tools/Failure details",
  id: "components-tool-error-card",
  component: ToolErrorCard,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component: docs,
      },
    },
  },
  args: {
    tool: samples[0].tool,
    error: samples[0].error,
    subtitle: samples[0].subtitle,
  },
  argTypes: {
    tool: {
      control: "select",
      options: ["patch", "shell", "read", "glob", "grep", "webfetch", "websearch", "question"],
    },
    error: {
      control: "text",
    },
    subtitle: {
      control: "text",
    },
  },
  render: (props: { tool: string; error: string; subtitle?: string }) => {
    return <ToolErrorCard tool={props.tool} error={props.error} subtitle={props.subtitle} />
  },
}

export const All = {
  render: () => {
    return (
      <div style="display: flex; flex-direction: column; gap: 12px; max-width: 720px;">
        <For each={samples}>
          {(item) => (
            <ToolErrorCard
              tool={item.tool}
              error={item.error}
              subtitle={item.subtitle}
              defaultOpen={item.defaultOpen}
            />
          )}
        </For>
      </div>
    )
  },
}

export const CallbackNavigation = {
  render: () => {
    const [state, setState] = createStore({ count: 0, sessionID: "none" })

    return (
      <DataProvider
        data={{ session: [], session_status: {}, session_diff: {} }}
        directory="/project"
        onNavigateToSession={(sessionID) => setState({ sessionID, count: state.count + 1 })}
      >
        <ToolDisplay
          id="failed-child"
          tool="subagent"
          status="error"
          error="Agent failed"
          input={{ description: "Inspect failed agent" }}
          metadata={{ sessionID: "ses_private_child" }}
        />
        <ToolDisplay
          id="failed-without-child"
          tool="subagent"
          status="error"
          error="Agent failed"
          input={{ description: "No child available" }}
          metadata={{}}
        />
        <ToolDisplay
          id="failed-shell"
          tool="shell"
          status="error"
          error="Command failed"
          input={{ command: "echo example" }}
          metadata={{}}
        />
        <p role="status">
          Opened {state.sessionID} {state.count} times
        </p>
      </DataProvider>
    )
  },
}
