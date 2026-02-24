import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "crypto";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";

const ARCHIVE_PATH = join(
  process.env.HOME ?? ".",
  "Documents", "MCPs", "todoist-mcp", "deleted-tasks-archive.json"
);

function archiveTask(task: Record<string, unknown>) {
  let archive: unknown[] = [];
  try {
    if (existsSync(ARCHIVE_PATH)) {
      archive = JSON.parse(readFileSync(ARCHIVE_PATH, "utf8")) as unknown[];
    }
  } catch {
    // Corrupted file — start fresh rather than blocking the delete
    archive = [];
  }
  archive.push({ ...task, deleted_at: new Date().toISOString() });
  // Keep only the most recent 500 entries
  if (archive.length > 500) archive = archive.slice(-500);
  writeFileSync(ARCHIVE_PATH, JSON.stringify(archive, null, 2), "utf8");
}

const API_TOKEN = process.env.TODOIST_API_TOKEN;
const PROJECT_ID = process.env.TODOIST_PROJECT_ID;

if (!API_TOKEN || !PROJECT_ID) {
  console.error(
    "Error: TODOIST_API_TOKEN and TODOIST_PROJECT_ID environment variables are required."
  );
  process.exit(1);
}

const BASE_URL = "https://api.todoist.com/api/v1";

async function todoistFetch(path: string, options: RequestInit = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Todoist API error ${res.status}: ${text}`);
  }

  if (res.status === 204) return null;
  return res.json();
}

interface TodoistTask {
  id: string;
  content: string;
  description?: string;
  priority: number;
  due?: { date: string; datetime?: string; string: string };
  labels: string[];
  section_id: string | null;
  parent_id: string | null;
  is_completed: boolean;
}

function slimTask(t: Record<string, unknown>): TodoistTask {
  return {
    id: t.id as string,
    content: t.content as string,
    ...(t.description ? { description: t.description as string } : {}),
    priority: t.priority as number,
    ...(t.due ? { due: t.due as TodoistTask["due"] } : {}),
    labels: (t.labels as string[]) ?? [],
    section_id: (t.section_id as string | null) ?? null,
    parent_id: (t.parent_id as string | null) ?? null,
    is_completed: (t.is_completed as boolean) ?? false,
  };
}

// Follows next_cursor pagination until all results are collected.
async function todoistFetchAll(path: string, params: URLSearchParams): Promise<unknown[]> {
  const all: unknown[] = [];
  let cursor: string | null = null;

  do {
    if (cursor) params.set("cursor", cursor);
    const data = await todoistFetch(`${path}?${params}`);
    if (data && Array.isArray(data.results)) {
      all.push(...data.results);
      cursor = data.next_cursor ?? null;
    } else {
      break;
    }
  } while (cursor);

  return all;
}

async function assertTaskInProject(task_id: string) {
  const task = await todoistFetch(`/tasks/${task_id}`) as Record<string, unknown>;
  if (task.project_id !== PROJECT_ID) {
    throw new Error(
      `Task ${task_id} does not belong to the configured project (${PROJECT_ID}). Access denied.`
    );
  }
  return task;
}

const server = new McpServer({
  name: "todoist-mcp",
  version: "1.0.0",
});

// ── get_project ──────────────────────────────────────────────────────────────

server.tool(
  "get_project",
  "Get details about the configured Todoist project",
  {},
  async () => {
    const project = await todoistFetch(`/projects/${PROJECT_ID}`);
    return {
      content: [{ type: "text", text: JSON.stringify(project, null, 2) }],
    };
  }
);

// ── get_tasks ─────────────────────────────────────────────────────────────────

server.tool(
  "get_tasks",
  "Get tasks from the configured Todoist project",
  {
    section_id: z
      .string()
      .optional()
      .describe("Filter tasks by section ID within the project"),
    label: z
      .string()
      .optional()
      .describe("Filter tasks by label name"),
    is_completed: z
      .boolean()
      .optional()
      .describe("Set to true to retrieve completed tasks instead of active tasks"),
  },
  async ({ section_id, label, is_completed }) => {
    const params = new URLSearchParams({ project_id: PROJECT_ID! });
    if (section_id) params.set("section_id", section_id);
    if (label) params.set("label", label);
    if (is_completed) params.set("is_completed", "true");

    const raw = await todoistFetchAll("/tasks", params);
    const tasks = (raw as Record<string, unknown>[]).map(slimTask);
    return {
      content: [{ type: "text", text: JSON.stringify(tasks, null, 2) }],
    };
  }
);

// ── get_sections ──────────────────────────────────────────────────────────────

server.tool(
  "get_sections",
  "Get all sections within the configured Todoist project",
  {},
  async () => {
    const params = new URLSearchParams({ project_id: PROJECT_ID! });
    const sections = await todoistFetchAll("/sections", params);
    return {
      content: [{ type: "text", text: JSON.stringify(sections, null, 2) }],
    };
  }
);

// ── create_task ───────────────────────────────────────────────────────────────

server.tool(
  "create_task",
  "Create a new task in the configured Todoist project",
  {
    content: z.string().describe("Task title"),
    description: z.string().optional().describe("Optional task description (markdown supported)"),
    section_id: z.string().optional().describe("Section ID to place the task in"),
    due_string: z
      .string()
      .optional()
      .describe("Due date in natural language, e.g. 'tomorrow', 'next Monday at 9am'"),
    priority: z
      .number()
      .int()
      .min(1)
      .max(4)
      .default(2)
      .describe("Priority level: 1 = normal, 2 = medium (default), 3 = high, 4 = urgent"),
    labels: z
      .array(z.string())
      .optional()
      .describe("List of label names to apply"),
    parent_id: z
      .string()
      .optional()
      .describe("ID of the parent task to nest this under as a subtask"),
  },
  async ({ content, description, section_id, due_string, priority, labels, parent_id }) => {
    if (parent_id) {
      await assertTaskInProject(parent_id);
    }
    const task = await todoistFetch("/tasks", {
      method: "POST",
      body: JSON.stringify({
        content,
        description,
        section_id,
        due_string,
        priority,
        labels,
        parent_id,
        project_id: PROJECT_ID,
      }),
    });
    return {
      content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
    };
  }
);

// ── update_task ───────────────────────────────────────────────────────────────

server.tool(
  "update_task",
  "Update an existing task. The task must belong to the configured project.",
  {
    task_id: z.string().describe("The ID of the task to update"),
    content: z.string().optional().describe("New task title"),
    description: z.string().optional().describe("New task description"),
    due_string: z
      .string()
      .optional()
      .describe("New due date in natural language, e.g. 'next Friday'"),
    priority: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe("New priority: 1 = normal, 2 = medium, 3 = high, 4 = urgent"),
    labels: z
      .array(z.string())
      .optional()
      .describe("Updated list of label names (replaces existing labels)"),
  },
  async ({ task_id, content, description, due_string, priority, labels }) => {
    await assertTaskInProject(task_id);

    const task = await todoistFetch(`/tasks/${task_id}`, {
      method: "POST",
      body: JSON.stringify({ content, description, due_string, priority, labels }),
    });
    return {
      content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
    };
  }
);

// ── complete_task ─────────────────────────────────────────────────────────────

server.tool(
  "complete_task",
  "Mark a task as complete. The task must belong to the configured project.",
  {
    task_id: z.string().describe("The ID of the task to complete"),
  },
  async ({ task_id }) => {
    await assertTaskInProject(task_id);
    await todoistFetch(`/tasks/${task_id}/close`, { method: "POST" });
    return {
      content: [{ type: "text", text: `Task ${task_id} marked as complete.` }],
    };
  }
);

// ── delete_task ───────────────────────────────────────────────────────────────

server.tool(
  "delete_task",
  "Permanently delete a task. The task must belong to the configured project.",
  {
    task_id: z.string().describe("The ID of the task to delete"),
  },
  async ({ task_id }) => {
    const task = await assertTaskInProject(task_id);
    archiveTask(task);
    await todoistFetch(`/tasks/${task_id}`, { method: "DELETE" });
    return {
      content: [{ type: "text", text: `Task ${task_id} deleted and archived to deleted-tasks-archive.json.` }],
    };
  }
);

// ── get_reminders ─────────────────────────────────────────────────────────────

async function syncFetch(body: Record<string, unknown>) {
  const res = await fetch(`${BASE_URL}/sync`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Todoist Sync API error ${res.status}: ${text}`);
  }
  return res.json();
}

server.tool(
  "get_reminders",
  "Get reminders for a specific task, or all reminders across the configured project.",
  {
    task_id: z
      .string()
      .optional()
      .describe("Filter reminders to a specific task ID. If omitted, returns all project reminders."),
  },
  async ({ task_id }) => {
    if (task_id) await assertTaskInProject(task_id);

    const data = await syncFetch({ sync_token: "*", resource_types: ["reminders"] });
    let reminders = (data.reminders ?? []) as Record<string, unknown>[];

    if (task_id) {
      reminders = reminders.filter((r) => r.item_id === task_id);
    } else {
      // Scope to project: fetch all task IDs in the project then filter
      const tasks = await todoistFetchAll("/tasks", new URLSearchParams({ project_id: PROJECT_ID! }));
      const taskIds = new Set((tasks as Record<string, unknown>[]).map((t) => t.id as string));
      reminders = reminders.filter((r) => taskIds.has(r.item_id as string));
    }

    return {
      content: [{ type: "text", text: JSON.stringify(reminders, null, 2) }],
    };
  }
);

// ── add_reminder ──────────────────────────────────────────────────────────────

server.tool(
  "add_reminder",
  "Add a reminder to a task. The task must belong to the configured project.",
  {
    task_id: z.string().describe("The ID of the task to add a reminder to"),
    due_string: z
      .string()
      .describe("When to be reminded, in natural language e.g. 'tomorrow at 9am', 'in 2 hours'"),
  },
  async ({ task_id, due_string }) => {
    await assertTaskInProject(task_id);
    const data = await syncFetch({
      commands: [{
        type: "reminder_add",
        uuid: randomUUID(),
        temp_id: randomUUID(),
        args: {
          item_id: task_id,
          type: "absolute",
          due: { string: due_string, lang: "en" },
        },
      }],
    });
    const status = Object.values(data.sync_status ?? {})[0];
    if (status !== "ok") throw new Error(`Failed to add reminder: ${JSON.stringify(status)}`);
    const tempId = Object.keys(data.temp_id_mapping ?? {})[0];
    const reminderId = data.temp_id_mapping?.[tempId];
    return {
      content: [{ type: "text", text: `Reminder added (id: ${reminderId}) for task ${task_id} — due: ${due_string}` }],
    };
  }
);

// ── delete_reminder ───────────────────────────────────────────────────────────

server.tool(
  "delete_reminder",
  "Delete a reminder by its ID. The reminder must belong to a task in the configured project.",
  {
    reminder_id: z.string().describe("The ID of the reminder to delete"),
  },
  async ({ reminder_id }) => {
    // Verify the reminder belongs to a task in the project
    const syncData = await syncFetch({ sync_token: "*", resource_types: ["reminders"] });
    const reminders = (syncData.reminders ?? []) as Record<string, unknown>[];
    const reminder = reminders.find((r) => r.id === reminder_id);
    if (!reminder) throw new Error(`Reminder ${reminder_id} not found.`);
    await assertTaskInProject(reminder.item_id as string);

    const data = await syncFetch({
      commands: [{
        type: "reminder_delete",
        uuid: randomUUID(),
        args: { id: reminder_id },
      }],
    });
    const status = Object.values(data.sync_status ?? {})[0];
    if (status !== "ok") throw new Error(`Failed to delete reminder: ${JSON.stringify(status)}`);
    return {
      content: [{ type: "text", text: `Reminder ${reminder_id} deleted.` }],
    };
  }
);

// ── get_comments ──────────────────────────────────────────────────────────────

server.tool(
  "get_comments",
  "Get all comments on a task. The task must belong to the configured project.",
  {
    task_id: z.string().describe("The ID of the task to get comments for"),
  },
  async ({ task_id }) => {
    await assertTaskInProject(task_id);
    const params = new URLSearchParams({ task_id });
    const comments = await todoistFetchAll("/comments", params);
    return {
      content: [{ type: "text", text: JSON.stringify(comments, null, 2) }],
    };
  }
);

// ── add_comment ───────────────────────────────────────────────────────────────

server.tool(
  "add_comment",
  "Add a comment to a task. The task must belong to the configured project.",
  {
    task_id: z.string().describe("The ID of the task to comment on"),
    content: z.string().describe("The comment text (markdown supported)"),
  },
  async ({ task_id, content }) => {
    await assertTaskInProject(task_id);
    const comment = await todoistFetch("/comments", {
      method: "POST",
      body: JSON.stringify({ task_id, content }),
    });
    return {
      content: [{ type: "text", text: JSON.stringify(comment, null, 2) }],
    };
  }
);

// ── start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
