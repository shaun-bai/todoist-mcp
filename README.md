# Todoist MCP Server — Project-Scoped

A custom MCP server wrapping the Todoist API, scoped to a single project. Built as a Claude Desktop `.dxt` extension. Supports task CRUD, subtasks, comments, reminders, and auto-archives deleted tasks locally. All operations enforce project-level isolation — requests targeting other projects are rejected.

## Tools

| Tool | Description |
|---|---|
| `get_project` | Get details about the configured project |
| `get_tasks` | List tasks (filterable by section, label, completion status) |
| `get_sections` | List sections within the project |
| `create_task` | Create a task (supports subtasks via `parent_id`) |
| `update_task` | Update a task's title, description, due date, priority, or labels |
| `complete_task` | Mark a task as complete |
| `delete_task` | Delete a task (auto-archived to local JSON before deletion) |
| `get_reminders` | Get reminders for a task or all project reminders |
| `add_reminder` | Set a reminder with natural language time |
| `delete_reminder` | Remove a reminder |
| `get_comments` | Get all comments on a task |
| `add_comment` | Post a comment to a task |

## Setup

### 1. Get your Todoist credentials

- **API Token**: Todoist → Settings → Integrations → Developer
- **Project ID**: Open your project in Todoist web — the ID is the last segment of the URL (e.g. `https://app.todoist.com/app/project/my-project-6Hpp8CmhqvQMVXv9` → `6Hpp8CmhqvQMVXv9`)

### 2. Install as a Claude Desktop extension

Build the `.dxt` package:

```bash
npm install
npm run build
npx esbuild src/index.ts --bundle --platform=node --format=esm --outfile=dist/bundle.js
zip -r todoist-mcp.dxt manifest.json dist/bundle.js
```

Double-click `todoist-mcp.dxt` to install in Claude Desktop. Enter your API token and project ID when prompted.

### 3. Or run standalone

```bash
npm install
npm run build
TODOIST_API_TOKEN=your_token TODOIST_PROJECT_ID=your_project_id node dist/index.js
```

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `TODOIST_API_TOKEN` | Yes | Your Todoist API token |
| `TODOIST_PROJECT_ID` | Yes | The project ID to scope all operations to |
