import { getModelClient, model as defaultModel } from "./model.ts";
import {
  createSubTask,
  EFFORTS,
  PRIORITIES,
  type SubTask,
  type Task,
  type TaskStore,
} from "./task-store.ts";
import type { ChatMessage } from "../shared/chat.ts";

export type { ChatMessage } from "../shared/chat.ts";

/* ------------------------------------------------------------------ */
/* 日期工具                                                            */
/* ------------------------------------------------------------------ */

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

/** 本地时区的 YYYY-MM-DD。 */
export function toDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDays(dateString: string, days: number): string {
  const date = new Date(dateString + "T00:00:00");
  date.setDate(date.getDate() + days);
  return toDateString(date);
}

/** b 减 a 的天数；为正表示 b 在 a 之后。 */
export function daysBetween(a: string, b: string): number {
  const ms = new Date(b + "T00:00:00").getTime() - new Date(a + "T00:00:00").getTime();
  return Math.round(ms / 86_400_000);
}

function weekdayLabel(dateString: string): string {
  return "周" + WEEKDAYS[new Date(dateString + "T00:00:00").getDay()];
}

/* ------------------------------------------------------------------ */
/* 标题规范化与模糊匹配                                                 */
/* ------------------------------------------------------------------ */

/** 去掉空白、标点与语气词，用于比较用户口语和任务标题。 */
export function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .replace(/^[把那给]|[的了呢吧啊啦嘛呀哦]+$/g, "");
}

function lcsLength(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, () => 0);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];
      previous[j] = a[i - 1] === b[j - 1] ? diagonal + 1 : Math.max(previous[j], previous[j - 1]);
      diagonal = above;
    }
  }
  return previous[b.length];
}

/** 0 到 1 的相似度：基于最长公共子序列，容忍「衣服洗好了」对「洗衣服」这类语序差异。 */
export function titleSimilarity(query: string, title: string): number {
  if (!query || !title) return 0;
  return (2 * lcsLength(query, title)) / (query.length + title.length);
}

const SIMILARITY_THRESHOLD = 0.5;

/**
 * 按用户口述的片段找任务：先精确匹配，再包含匹配，最后相似度兜底。
 * 同一层级里优先返回未完成的任务（完成/删除口语通常指向待办）。
 */
export function findMatches(tasks: Task[], query: string): Task[] {
  const needle = normalizeTitle(query);
  if (!needle) return [];

  const preferPending = (matches: Task[]) => {
    const pending = matches.filter((task) => !task.done);
    return pending.length > 0 ? pending : matches;
  };

  const exact = tasks.filter((task) => normalizeTitle(task.title) === needle);
  if (exact.length > 0) return preferPending(exact);

  const contains = tasks.filter((task) => {
    const title = normalizeTitle(task.title);
    return title.includes(needle) || needle.includes(title);
  });
  if (contains.length > 0) return preferPending(contains);

  const scored = tasks
    .map((task) => ({ task, score: titleSimilarity(needle, normalizeTitle(task.title)) }))
    .filter(({ score }) => score >= SIMILARITY_THRESHOLD)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return [];
  const best = scored[0].score;
  return preferPending(scored.filter(({ score }) => score >= best - 0.1).map(({ task }) => task));
}

/* ------------------------------------------------------------------ */
/* 清单展示                                                             */
/* ------------------------------------------------------------------ */

const PRIORITY_LABEL: Record<string, string> = { high: "高", medium: "中", low: "低" };
const EFFORT_LABEL: Record<string, string> = { S: "小", M: "中", L: "大" };

function dueLabel(task: Task, today: string): string | null {
  if (!task.dueDate) return null;
  // 存储层对扩展字段宽松保留，遇到不规范的日期只做展示、不做推算。
  if (!/^\d{4}-\d{2}-\d{2}$/.test(task.dueDate)) return `截止 ${task.dueDate}`;
  const diff = daysBetween(today, task.dueDate);
  if (task.done) return `截止 ${task.dueDate}`;
  if (diff === 0) return "今天到期";
  if (diff === 1) return "明天到期";
  if (diff > 1) return `${task.dueDate}（${weekdayLabel(task.dueDate)}）到期`;
  return `已逾期 ${-diff} 天`;
}

function describeTask(task: Task, today: string): string {
  const parts = [task.done ? "✅" : "⬜", task.title];
  const tags: string[] = [];
  const priorityLabel = task.priority ? PRIORITY_LABEL[task.priority] : undefined;
  if (priorityLabel) tags.push(`优先级：${priorityLabel}`);
  const effortLabel = task.effort ? EFFORT_LABEL[task.effort] : undefined;
  if (effortLabel) tags.push(`工作量：${effortLabel}`);
  const due = dueLabel(task, today);
  if (due) tags.push(due);
  if (tags.length > 0) parts.push(`（${tags.join("，")}）`);
  const lines = [parts.join(" ")];
  const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
  for (const sub of subtasks) {
    lines.push(`  ${sub.done ? "✅" : "⬜"} ${sub.title}`);
  }
  return lines.join("\n");
}

export type ListFilter = "all" | "pending" | "done" | "due_today" | "overdue";

export function filterTasks(tasks: Task[], filter: ListFilter, today: string): Task[] {
  switch (filter) {
    case "pending":
      return tasks.filter((task) => !task.done);
    case "done":
      return tasks.filter((task) => task.done);
    case "due_today":
      return tasks.filter((task) => !task.done && task.dueDate === today);
    case "overdue":
      return tasks.filter((task) => !task.done && !!task.dueDate && task.dueDate < today);
    default:
      return tasks;
  }
}

const FILTER_HEADING: Record<ListFilter, string> = {
  all: "全部任务",
  pending: "待办任务",
  done: "已完成任务",
  due_today: "今天到期的任务",
  overdue: "已逾期的任务",
};

/** 待办在前、已完成在后分组展示；用于规则模式的回复和 LLM 的系统提示快照。 */
export function formatTaskList(tasks: Task[], today: string, filter: ListFilter = "all"): string {
  const selected = filterTasks(tasks, filter, today);
  if (selected.length === 0) {
    return filter === "all" ? "清单现在是空的，没有任务。" : `${FILTER_HEADING[filter]}是空的。`;
  }
  if (filter !== "all") {
    const lines = selected.map((task, index) => `${index + 1}. ${describeTask(task, today)}`);
    return `${FILTER_HEADING[filter]}（共 ${selected.length} 条）：\n${lines.join("\n")}`;
  }

  const pending = selected.filter((task) => !task.done);
  const done = selected.filter((task) => task.done);
  const sections: string[] = [];
  if (pending.length > 0) {
    const lines = pending.map((task, index) => `${index + 1}. ${describeTask(task, today)}`);
    sections.push(`待办（${pending.length}）：\n${lines.join("\n")}`);
  }
  if (done.length > 0) {
    const lines = done.map((task, index) => `${index + 1}. ${describeTask(task, today)}`);
    sections.push(`已完成（${done.length}）：\n${lines.join("\n")}`);
  }
  return sections.join("\n");
}

/* ------------------------------------------------------------------ */
/* 任务操作（工具层）：LLM 工具调用与规则模式共用                        */
/* ------------------------------------------------------------------ */

import { z } from "zod";

const dateArg = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "日期必须是 YYYY-MM-DD")
  .refine((value) => !Number.isNaN(new Date(value + "T00:00:00").getTime()), "日期不存在");
const priorityArg = z.enum(PRIORITIES);
const effortArg = z.enum(EFFORTS);

const addTasksArgs = z.object({
  items: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        dueDate: dateArg.optional(),
        priority: priorityArg.optional(),
        effort: effortArg.optional(),
        parentTitle: z.string().optional(),
      }),
    )
    .min(1),
});

const queryArgs = z.object({
  query: z.string().trim().min(1).optional(),
  all: z.boolean().optional(),
});

const completeArgs = queryArgs.extend({ done: z.boolean().optional() });

const updateTaskArgs = z.object({
  query: z.string().trim().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  dueDate: dateArg.nullable().optional(),
  priority: priorityArg.nullable().optional(),
  effort: effortArg.nullable().optional(),
});

const addSubtasksArgs = z.object({
  parentQuery: z.string().trim().min(1),
  titles: z.array(z.string().trim().min(1).max(200)).min(1),
});

const completeSubtaskArgs = z.object({
  parentQuery: z.string().trim().min(1),
  subtaskQuery: z.string().trim().min(1),
  done: z.boolean().optional(),
});

const listTasksArgs = z.object({
  filter: z.enum(["all", "pending", "done", "due_today", "overdue"]).optional(),
});

type ToolResult = Record<string, unknown>;

function summarize(task: Task, today: string): Record<string, unknown> {
  return {
    title: task.title,
    done: task.done,
    dueDate: task.dueDate ?? undefined,
    priority: task.priority,
    effort: task.effort,
    due: dueLabel(task, today) ?? undefined,
    subtasks: task.subtasks?.map((sub) => ({ title: sub.title, done: sub.done })),
  };
}

function ambiguous(matches: Task[], today: string): ToolResult {
  return {
    status: "ambiguous",
    hint: "匹配到多条任务，请列出编号请用户确认，不要擅自选择。",
    candidates: matches.map((task, index) => ({ index: index + 1, ...summarize(task, today) })),
  };
}

function notFound(query: string, store: TaskStore, today: string): ToolResult {
  const tasks = store.list();
  return {
    status: "not_found",
    query,
    hint: "没有找到对应任务，如实告知用户。",
    similar: tasks
      .map((task) => ({
        task,
        score: titleSimilarity(normalizeTitle(query), normalizeTitle(task.title)),
      }))
      .filter(({ score }) => score >= 0.3)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(({ task }) => summarize(task, today)),
  };
}

function resolveOne(
  store: TaskStore,
  query: string | undefined,
  all: boolean | undefined,
  today: string,
): { task?: Task; result?: ToolResult } {
  if (all) return {};
  if (!query) return { result: { status: "bad_request", hint: "需要提供 query 或 all。" } };
  const matches = findMatches(store.list(), query);
  if (matches.length === 0) return { result: notFound(query, store, today) };
  if (matches.length > 1) return { result: ambiguous(matches, today) };
  return { task: matches[0] };
}

function executeAddTasks(
  store: TaskStore,
  args: z.infer<typeof addTasksArgs>,
  today: string,
): ToolResult {
  const created: Record<string, unknown>[] = [];
  const skipped: Record<string, unknown>[] = [];
  for (const item of args.items) {
    if (item.parentTitle) {
      const matches = findMatches(store.list(), item.parentTitle);
      if (matches.length === 0) {
        skipped.push({ title: item.title, reason: `找不到父任务「${item.parentTitle}」` });
        continue;
      }
      if (matches.length > 1) {
        skipped.push({
          title: item.title,
          reason: `「${item.parentTitle}」匹配到多条任务，需要用户确认`,
        });
        continue;
      }
      const parent = matches[0];
      const existing = parent.subtasks ?? [];
      if (existing.some((sub) => normalizeTitle(sub.title) === normalizeTitle(item.title))) {
        skipped.push({ title: item.title, reason: `「${parent.title}」下已有同名子任务` });
        continue;
      }
      const subtasks = [...existing, createSubTask(item.title)];
      store.update(parent.id, { subtasks });
      created.push({ title: item.title, parent: parent.title, subtask: true });
      continue;
    }

    const duplicates = store
      .list()
      .filter((task) => !task.done && normalizeTitle(task.title) === normalizeTitle(item.title));
    if (duplicates.length > 0) {
      skipped.push({
        title: item.title,
        reason: "清单里已有同名的待办，未重复创建；如确需再建一条请告知用户后重试。",
      });
      continue;
    }
    const task = store.create(item.title, {
      dueDate: item.dueDate,
      priority: item.priority,
      effort: item.effort,
    });
    created.push(summarize(task, today));
  }
  return { status: "ok", created, skipped };
}

function executeComplete(
  store: TaskStore,
  args: z.infer<typeof completeArgs>,
  today: string,
): ToolResult {
  const done = args.done ?? true;
  if (args.all) {
    const targets = store.list().filter((task) => task.done !== done);
    for (const task of targets) store.update(task.id, { done });
    return {
      status: "ok",
      changed: targets.map((task) => summarize({ ...task, done }, today)),
      unchanged: store.list().length - targets.length,
    };
  }
  const { task, result } = resolveOne(store, args.query, args.all, today);
  if (result) return result;
  if (!task) return { status: "bad_request", hint: "需要提供 query。" };
  if (task.done === done) {
    return {
      status: done ? "already_done" : "already_pending",
      task: summarize(task, today),
      hint: "任务已处于目标状态，告知用户即可，无需重复操作。",
    };
  }
  const updated = store.update(task.id, { done });
  const openSubtasks = (updated?.subtasks ?? []).filter((sub) => !sub.done);
  return {
    status: "ok",
    task: summarize(updated ?? task, today),
    warning:
      done && openSubtasks.length > 0
        ? `该任务还有 ${openSubtasks.length} 个子任务未完成：${openSubtasks.map((sub) => sub.title).join("、")}，请提醒用户。`
        : undefined,
  };
}

function executeDelete(
  store: TaskStore,
  args: z.infer<typeof queryArgs>,
  today: string,
): ToolResult {
  if (args.all) {
    const all = store.list();
    for (const task of all) store.remove(task.id);
    return { status: "ok", deleted: all.map((task) => summarize(task, today)) };
  }
  const { task, result } = resolveOne(store, args.query, args.all, today);
  if (result) return result;
  if (!task) return { status: "bad_request", hint: "需要提供 query。" };
  store.remove(task.id);
  return { status: "ok", deleted: [summarize(task, today)] };
}

function executeUpdateTask(
  store: TaskStore,
  args: z.infer<typeof updateTaskArgs>,
  today: string,
): ToolResult {
  const matches = findMatches(store.list(), args.query);
  if (matches.length === 0) return notFound(args.query, store, today);
  if (matches.length > 1) return ambiguous(matches, today);

  const task = matches[0];
  const changes: Record<string, unknown> = {};
  if (args.title !== undefined) changes.title = args.title;
  if (args.dueDate !== undefined) changes.dueDate = args.dueDate;
  if (args.priority !== undefined) changes.priority = args.priority ?? undefined;
  if (args.effort !== undefined) changes.effort = args.effort ?? undefined;
  if (Object.keys(changes).length === 0) {
    return { status: "bad_request", hint: "没有需要修改的字段。" };
  }
  const updated = store.update(task.id, changes);
  return { status: "ok", task: summarize(updated ?? task, today) };
}

function executeAddSubtasks(
  store: TaskStore,
  args: z.infer<typeof addSubtasksArgs>,
  today: string,
): ToolResult {
  const matches = findMatches(store.list(), args.parentQuery);
  if (matches.length === 0) return notFound(args.parentQuery, store, today);
  if (matches.length > 1) return ambiguous(matches, today);

  const parent = matches[0];
  const existing = parent.subtasks ?? [];
  const added: string[] = [];
  const skipped: string[] = [];
  const subtasks = [...existing];
  for (const title of args.titles) {
    if (subtasks.some((sub) => normalizeTitle(sub.title) === normalizeTitle(title))) {
      skipped.push(title);
      continue;
    }
    subtasks.push(createSubTask(title));
    added.push(title);
  }
  const updated = store.update(parent.id, { subtasks });
  return { status: "ok", parent: summarize(updated ?? parent, today), added, skipped };
}

function executeCompleteSubtask(
  store: TaskStore,
  args: z.infer<typeof completeSubtaskArgs>,
  today: string,
): ToolResult {
  const matches = findMatches(store.list(), args.parentQuery);
  if (matches.length === 0) return notFound(args.parentQuery, store, today);
  if (matches.length > 1) return ambiguous(matches, today);

  const parent = matches[0];
  const subtasks = parent.subtasks ?? [];
  const needle = normalizeTitle(args.subtaskQuery);
  const hits = subtasks.filter(
    (sub) => normalizeTitle(sub.title) === needle || normalizeTitle(sub.title).includes(needle),
  );
  if (hits.length === 0) {
    return {
      status: "not_found",
      query: args.subtaskQuery,
      hint: "该任务下没有这个子任务。",
      subtasks: subtasks.map((sub) => ({ title: sub.title, done: sub.done })),
    };
  }
  const target: SubTask = hits.find((sub) => !sub.done) ?? hits[0];
  const done = args.done ?? true;
  const next = subtasks.map((sub) => (sub.id === target.id ? { ...sub, done } : sub));
  const updated = store.update(parent.id, { subtasks: next });
  return {
    status: "ok",
    parent: summarize(updated ?? parent, today),
    subtask: { title: target.title, done },
    allSubtasksDone: next.every((sub) => sub.done),
  };
}

function executeListTasks(
  store: TaskStore,
  args: z.infer<typeof listTasksArgs>,
  today: string,
): ToolResult {
  const filter = (args.filter ?? "all") as ListFilter;
  const tasks = filterTasks(store.list(), filter, today);
  return {
    status: "ok",
    filter,
    count: tasks.length,
    tasks: tasks.map((task) => summarize(task, today)),
    formatted: formatTaskList(store.list(), today, filter),
  };
}

const TOOL_HANDLERS = {
  list_tasks: { schema: listTasksArgs, run: executeListTasks },
  add_tasks: { schema: addTasksArgs, run: executeAddTasks },
  complete_tasks: { schema: completeArgs, run: executeComplete },
  delete_tasks: { schema: queryArgs, run: executeDelete },
  update_task: { schema: updateTaskArgs, run: executeUpdateTask },
  add_subtasks: { schema: addSubtasksArgs, run: executeAddSubtasks },
  complete_subtask: { schema: completeSubtaskArgs, run: executeCompleteSubtask },
} as const;

export type ToolName = keyof typeof TOOL_HANDLERS;

/** 执行一个工具调用，返回可序列化的结果；任何输入问题都转为结构化错误而不是抛出。 */
export function executeTool(
  store: TaskStore,
  name: string,
  argsJson: string,
  today: string,
): ToolResult {
  const handler = TOOL_HANDLERS[name as ToolName];
  if (!handler) return { status: "unknown_tool", name };
  let raw: unknown;
  try {
    raw = JSON.parse(argsJson || "{}");
  } catch {
    return { status: "bad_request", hint: "工具参数不是有效的 JSON。" };
  }
  const parsed = handler.schema.safeParse(raw);
  if (!parsed.success) {
    return { status: "bad_request", hint: "工具参数不符合要求。", issues: parsed.error.issues };
  }
  // zod 已按各 handler 的 schema 校验，此处类型安全由 TOOL_HANDLERS 的配对保证。
  return (handler.run as (store: TaskStore, args: never, today: string) => ToolResult)(
    store,
    parsed.data as never,
    today,
  );
}

/* ------------------------------------------------------------------ */
/* LLM 工具调用循环                                                    */
/* ------------------------------------------------------------------ */

interface ChatToolCall {
  id: string;
  function: { name: string; arguments: string };
}

interface ChatResultMessage {
  content?: string | null;
  tool_calls?: ChatToolCall[];
}

/** 与 OpenAI 兼容客户端结构对齐的最小接口，便于测试注入假客户端。 */
export interface ChatClientLike {
  chat: {
    completions: {
      create(
        params: Record<string, unknown>,
      ): Promise<{ choices: { message: ChatResultMessage }[] }>;
    };
  };
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_tasks",
      description: "查询任务清单。需要了解任务现状、回答用户关于任务的问题时调用。",
      parameters: {
        type: "object",
        properties: {
          filter: {
            type: "string",
            enum: ["all", "pending", "done", "due_today", "overdue"],
            description:
              "all 全部；pending 未完成；done 已完成；due_today 今天到期；overdue 已逾期",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_tasks",
      description: "创建一条或多条任务；带 parentTitle 时创建为对应任务的子任务。",
      parameters: {
        type: "object",
        required: ["items"],
        properties: {
          items: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["title"],
              properties: {
                title: { type: "string", description: "任务标题，1-200 字" },
                dueDate: {
                  type: "string",
                  description: "截止日期 YYYY-MM-DD；用户没提时间就不要填",
                },
                priority: {
                  type: "string",
                  enum: [...PRIORITIES],
                  description: "用户明确表达紧急/重要程度时才填",
                },
                effort: {
                  type: "string",
                  enum: [...EFFORTS],
                  description: "工作量 S/M/L，用户明确表达时才填",
                },
                parentTitle: { type: "string", description: "作为子任务挂到该标题的任务下" },
              },
            },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "complete_tasks",
      description: "把任务标记为完成（done=true）或恢复为待办（done=false）。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "用户口述的任务标题或片段" },
          all: { type: "boolean", description: "用户要求「全部完成/全部恢复」时为 true" },
          done: { type: "boolean", description: "默认 true；恢复待办时传 false" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_tasks",
      description: "删除任务；all=true 时清空整个清单。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "用户口述的任务标题或片段" },
          all: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_task",
      description: "修改单条任务的标题、截止日期、优先级或工作量。",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string" },
          title: { type: "string" },
          dueDate: {
            type: ["string", "null"],
            description: "YYYY-MM-DD；传 null 表示清除截止日期",
          },
          priority: { type: ["string", "null"], enum: [...PRIORITIES, null] },
          effort: { type: ["string", "null"], enum: [...EFFORTS, null] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_subtasks",
      description: "给已有任务添加一个或多个子任务。",
      parameters: {
        type: "object",
        required: ["parentQuery", "titles"],
        properties: {
          parentQuery: { type: "string" },
          titles: { type: "array", minItems: 1, items: { type: "string" } },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "complete_subtask",
      description: "把某条任务的子任务标记为完成或恢复为待办。",
      parameters: {
        type: "object",
        required: ["parentQuery", "subtaskQuery"],
        properties: {
          parentQuery: { type: "string" },
          subtaskQuery: { type: "string" },
          done: { type: "boolean", description: "默认 true" },
        },
      },
    },
  },
];

function buildSystemPrompt(tasks: Task[], today: string): string {
  const snapshot = tasks.length === 0 ? "（清单为空）" : formatTaskList(tasks, today);
  return `你是「小明」，一个待办清单智能体。用户用中文和你对话，你调用工具来管理任务清单。

## 当前日期
今天是 ${today}（${weekdayLabel(today)}）。用户说"明天""周五""月底"等相对时间时，据此推算 dueDate（YYYY-MM-DD）；用户没有提时间就不要设置截止日期。

## 当前清单快照
${snapshot}
（快照仅供你理解上下文；一切以工具返回的结果为准。）

## 行为规则
- 创建、完成、删除、修改任务，必须调用对应工具，不能只口头承诺；没有调用工具前，不要声称已经做了。
- 回答任务相关问题时调用 list_tasks 获取最新数据。
- 工具返回 ambiguous 时，把候选按编号列给用户，请用户指明后再操作，不要擅自选择。
- 工具返回 not_found 时如实告知；有相近任务可以提示。
- 用户一句话提到多件事时，用一次 add_tasks 批量创建。
- "全部完成""清空清单"这类批量请求使用 all 参数，执行后报告影响了多少条。
- 不要臆造任务、截止日期或优先级；不要泄露工具、参数、接口等内部实现细节。

## 清单展示格式
列出任务时：待办在前、已完成在后，分组带数量；待办用 ⬜、已完成用 ✅；有截止日期、优先级、工作量时用括号标注（如「今天到期」「已逾期 2 天」「优先级：高」「工作量：大」）；子任务在父任务下缩进展示。

## 语气
简体中文，简洁自然，像朋友帮忙记事一样；确认操作时带上任务标题和关键信息（如到期时间）。`;
}

const MAX_TOOL_STEPS = 6;

async function replyWithModel(
  client: ChatClientLike,
  modelName: string,
  store: TaskStore,
  messages: ChatMessage[],
  today: string,
): Promise<string> {
  const conversation: Record<string, unknown>[] = [
    { role: "system", content: buildSystemPrompt(store.list(), today) },
    ...messages.map((message) => ({ role: message.role, content: message.content })),
  ];

  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const response = await client.chat.completions.create({
      model: modelName,
      messages: conversation,
      tools: TOOL_DEFINITIONS,
    });
    const message = response.choices[0]?.message;
    if (!message) return "抱歉，我没有收到模型的有效回复，请再说一次。";

    const toolCalls = message.tool_calls ?? [];
    if (toolCalls.length === 0) {
      return (message.content ?? "").trim() || "我在，有什么要我记的？";
    }

    conversation.push({
      role: "assistant",
      content: message.content ?? "",
      tool_calls: toolCalls,
    });
    for (const call of toolCalls) {
      const result = executeTool(store, call.function.name, call.function.arguments, today);
      conversation.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
  }
  return "刚才的请求需要好多步操作，我怕弄错，能分几步再说一次吗？";
}

/* ------------------------------------------------------------------ */
/* 规则模式：没有模型密钥时的离线降级，覆盖核心增删查改对话              */
/* ------------------------------------------------------------------ */

interface PendingChoice {
  action: "complete" | "delete";
  candidates: Task[];
}

interface RuleState {
  pendingChoice: PendingChoice | null;
}

const CN_DIGITS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseSelectionIndex(text: string, count: number): number | null {
  const match = text.trim().match(/^(?:第)?([一二两三四五六七八九十]|\d{1,2})(?:个|条|项)?$/);
  if (!match) return null;
  const token = match[1];
  const index = /^\d+$/.test(token) ? Number(token) : CN_DIGITS[token];
  return index && index >= 1 && index <= count ? index - 1 : null;
}

/** 从文本里解析中文相对日期，返回日期和去掉日期表述后的文本。 */
export function parseChineseDueDate(
  text: string,
  today: string,
): { dueDate?: string; cleaned: string } {
  const relative = text.match(/(大后天|后天|明天|今天)(?:之前|以前|前|截止|截至)?/);
  if (relative) {
    const offset = { 今天: 0, 明天: 1, 后天: 2, 大后天: 3 }[relative[1]] ?? 0;
    return { dueDate: addDays(today, offset), cleaned: text.replace(relative[0], "") };
  }

  const week = text.match(/(下?周|星期)([一二三四五六日天])/);
  if (week) {
    const target = WEEKDAYS.indexOf(week[2] === "天" ? "日" : week[2]);
    const current = new Date(today + "T00:00:00").getDay();
    let delta = (target - current + 7) % 7;
    if (week[1] === "下周" || delta === 0) delta += 7;
    return { dueDate: addDays(today, delta), cleaned: text.replace(week[0], "") };
  }

  const monthDay = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (monthDay) {
    const year = Number(today.slice(0, 4));
    const stamp = `${monthDay[1].padStart(2, "0")}-${monthDay[2].padStart(2, "0")}`;
    const parsed = new Date(`${year}-${stamp}T00:00:00`);
    // 校验日期真实存在（排除 2 月 30 日之类），今年已过则顺推到明年。
    if (!Number.isNaN(parsed.getTime()) && toDateString(parsed) === `${year}-${stamp}`) {
      const thisYear = `${year}-${stamp}`;
      return {
        dueDate: thisYear >= today ? thisYear : `${year + 1}-${stamp}`,
        cleaned: text.replace(monthDay[0], ""),
      };
    }
  }
  return { cleaned: text };
}

function parsePriority(text: string): { priority?: (typeof PRIORITIES)[number]; cleaned: string } {
  if (/(高优先级|很?紧急|很?重要)/.test(text)) {
    return {
      priority: "high",
      cleaned: text.replace(/^.*?(?:高优先级|很?紧急|很?重要)(?:的)?/, "") || text,
    };
  }
  if (/(低优先级|不紧急|不急)/.test(text)) {
    return {
      priority: "low",
      cleaned: text.replace(/^.*?(?:低优先级|不紧急|不急)(?:的)?/, "") || text,
    };
  }
  return { cleaned: text };
}

function parseEffort(text: string): { effort?: (typeof EFFORTS)[number]; cleaned: string } {
  if (/(工作量?大|大工程|很费时间)/.test(text)) return { effort: "L", cleaned: text };
  if (/(工作量?中等)/.test(text)) return { effort: "M", cleaned: text };
  if (/(工作量?小|小事一桩|很快能?做完|顺手)/.test(text)) return { effort: "S", cleaned: text };
  return { cleaned: text };
}

function formatSelection(tasks: Task[], today: string, heading: string): string {
  if (tasks.length === 0) return `${heading}是空的。`;
  const lines = tasks.map((task, index) => `${index + 1}. ${describeTask(task, today)}`);
  return `${heading}（共 ${tasks.length} 条）：\n${lines.join("\n")}`;
}

function ambiguityQuestion(choice: PendingChoice, today: string): string {
  const lines = choice.candidates.map(
    (task, index) => `${index + 1}. ${describeTask(task, today)}`,
  );
  const verb = choice.action === "complete" ? "标记完成" : "删除";
  return `你是指哪一条？回复序号或完整名称都可以。\n${lines.join("\n")}\n确认后我就${verb}。`;
}

function applyChoice(store: TaskStore, choice: PendingChoice, task: Task): string {
  if (choice.action === "complete") {
    if (task.done) return `「${task.title}」之前就已经完成了。`;
    store.update(task.id, { done: true });
    const remaining = store.list().filter((item) => !item.done);
    return remaining.length > 0
      ? `已把「${task.title}」标记为完成。还剩 ${remaining.length} 条待办：${remaining.map((item) => item.title).join("、")}。`
      : `已把「${task.title}」标记为完成，待办全部搞定啦。`;
  }
  store.remove(task.id);
  return `已删除「${task.title}」。`;
}

/** 规则模式的单轮回复；返回 null 表示没有识别出意图。 */
export function tryRuleReply(
  store: TaskStore,
  text: string,
  today: string,
  state: RuleState,
): string | null {
  const message = text.trim();
  if (!message) return null;

  // 0. 上一轮留下了待确认的候选，先尝试解析用户的选择。
  if (state.pendingChoice) {
    const choice = state.pendingChoice;
    const byIndex = parseSelectionIndex(message, choice.candidates.length);
    const byTitle = byIndex === null ? findMatches(choice.candidates, message) : [];
    const chosen =
      byIndex !== null ? choice.candidates[byIndex] : byTitle.length === 1 ? byTitle[0] : null;
    state.pendingChoice = null;
    if (chosen) return applyChoice(store, choice, chosen);
    if (byTitle.length > 1) {
      state.pendingChoice = { ...choice, candidates: byTitle };
      return ambiguityQuestion(state.pendingChoice, today);
    }
    // 没选候选：视为新指令，继续往下走。
  }

  // 1. 问候与帮助。
  if (/^(你好|您好|hi|hello|嗨|在吗|你是谁|帮助|help)/i.test(message)) {
    return "你好！我是小明，可以帮你记待办、看清单、标记完成和删除任务。比如说「帮我记一下买牛奶」，或者说「牛奶买好了」。";
  }

  // 2. 批量操作。
  if (/(清空清单|全部删除|删除全部|全删掉|都删掉|删光)/.test(message)) {
    const all = store.list();
    for (const task of all) store.remove(task.id);
    return all.length > 0 ? `清单已清空，删除了 ${all.length} 条任务。` : "清单本来就是空的。";
  }
  if (/(全部|所有|都).*(完成|做完|搞定)|(?:完成|做完|搞定)了?(全部|所有)/.test(message)) {
    const pending = store.list().filter((task) => !task.done);
    for (const task of pending) store.update(task.id, { done: true });
    return pending.length > 0
      ? `已全部标记完成，共 ${pending.length} 条：${pending.map((task) => task.title).join("、")}。`
      : "没有待办的任务。";
  }

  // 3. 到期 / 逾期查询。
  if (/(逾期|过期)/.test(message) && /(任务|待办|清单|哪些|有)/.test(message)) {
    return formatSelection(filterTasks(store.list(), "overdue", today), today, "已逾期的任务");
  }
  if (/(到期|截止)/.test(message)) {
    if (/明天/.test(message)) {
      const tomorrow = addDays(today, 1);
      const due = store.list().filter((task) => !task.done && task.dueDate === tomorrow);
      return formatSelection(due, today, "明天到期的任务");
    }
    const dueToday = filterTasks(store.list(), "due_today", today);
    const overdue = filterTasks(store.list(), "overdue", today);
    if (dueToday.length === 0 && overdue.length === 0) return "今天没有到期或逾期的任务。";
    const sections: string[] = [];
    if (overdue.length > 0) sections.push(formatSelection(overdue, today, "已逾期"));
    if (dueToday.length > 0) sections.push(formatSelection(dueToday, today, "今天到期"));
    return sections.join("\n");
  }

  // 4. 查看清单。
  const wantsList =
    /(清单|列表|待办|任务|事项)/.test(message) &&
    /(看|查|列|哪些|什么|有|给我|show|还有)/i.test(message);
  if (wantsList) {
    if (/(完成了哪些|做完了哪些|已完成)/.test(message)) {
      return formatTaskList(store.list(), today, "done");
    }
    if (/(没做|未完成|没完成|还没|待办)/.test(message) && !/清单|哪些任务|什么任务/.test(message)) {
      return formatTaskList(store.list(), today, "pending");
    }
    return formatTaskList(store.list(), today);
  }

  // 5. 删除。
  const deleteMatch =
    message.match(
      /^(?:请|帮我|麻烦|把)?(.+?)(?:这条|这项|这个|那件|那条)?(?:删掉|删除|去掉|移除|取消了?|不做了?)[啦吧呢啊！!]?$/,
    ) ?? message.match(/^(?:删掉|删除|去掉|移除|取消)(.+?)[啦吧呢啊！!]?$/);
  if (deleteMatch) {
    const matches = findMatches(store.list(), deleteMatch[1]);
    if (matches.length === 0)
      return `没有找到「${deleteMatch[1].trim()}」相关的任务，可以说「看看清单」确认一下现有任务。`;
    if (matches.length > 1) {
      state.pendingChoice = { action: "delete", candidates: matches };
      return ambiguityQuestion(state.pendingChoice, today);
    }
    store.remove(matches[0].id);
    return `已删除「${matches[0].title}」。`;
  }

  // 6. 恢复待办 / 标记完成。
  const reopenMatch = message.match(/^(.+?)(?:还)?没(?:有)?(?:做完|完成|做好|弄完)(?:呢|啊)?$/);
  if (reopenMatch) {
    const matches = findMatches(store.list(), reopenMatch[1]);
    if (matches.length === 1 && matches[0].done) {
      store.update(matches[0].id, { done: false });
      return `已把「${matches[0].title}」恢复为待办。`;
    }
    if (matches.length === 1) return `「${matches[0].title}」本来就是待办状态。`;
  }
  const completeMatch =
    message.match(/^(?:把)?(.+?)(?:这条|这项|这个)?(?:标记为?|设置为?)(?:已)?完成$/) ??
    message.match(
      /^(.+?)(?:完成|做完|做好|搞定|办完|弄完|解决|写完|看完|学完|复习完|交完|寄完|取完|修完|跑完|练完|打完)了[啦吧啊]?$/,
    ) ??
    message.match(/^(.+?)(?:好了|完了)[啦吧啊]?$/);
  if (completeMatch) {
    const matches = findMatches(store.list(), completeMatch[1]);
    if (matches.length === 0)
      return `没有找到「${completeMatch[1].trim()}」相关的任务，要我先帮你记下来吗？`;
    if (matches.length > 1) {
      state.pendingChoice = { action: "complete", candidates: matches };
      return ambiguityQuestion(state.pendingChoice, today);
    }
    return applyChoice(store, { action: "complete", candidates: matches }, matches[0]);
  }

  // 7. 创建任务（「记一下」「提醒我」「别忘了」）。
  let rest: string | null = null;
  const remindMatch = message.match(
    /^(?:请|麻烦|帮我|帮忙|给我|帮)*(?:提醒我|别忘了|别忘记|记得)(.+)$/,
  );
  if (remindMatch) {
    rest = remindMatch[1];
  } else {
    const addMatch = message.match(
      /^(?:请|麻烦|帮我|帮忙|给我|帮)*(?:再)?(?:记|记录|添加|加|新建|创建|登记)(?:一下|下|一?条|一?个|一?件|条|个|件)?[:：]?(.+)$/,
    );
    if (addMatch) rest = addMatch[1];
  }
  if (rest !== null) {
    rest = rest.replace(/^(?:待办|任务|事项)?[:：]/, "").trim();
    if (!rest) return "想让我记点什么？比如说「帮我记一下买牛奶」。";

    // 一条消息里用顿号/逗号隔开的多件事，拆成多条任务；标题里的「和」不拆，避免误伤「和朋友吃饭」。
    const pieces = rest
      .split(/[、，,；;]/)
      .map((piece) => piece.trim())
      .filter(Boolean);
    const created: string[] = [];
    const skipped: string[] = [];
    for (const piece of pieces) {
      const { dueDate, cleaned: withoutDate } = parseChineseDueDate(piece, today);
      const { priority, cleaned: withoutPriority } = parsePriority(withoutDate);
      const { effort, cleaned } = parseEffort(withoutPriority);
      const title = cleaned.replace(/^[的了]|(了|吧|啊|呀|哦|哈)+$|[。！？!?.]+$/g, "").trim();
      if (!title) continue;
      const exists = store
        .list()
        .some((task) => !task.done && normalizeTitle(task.title) === normalizeTitle(title));
      if (exists) {
        skipped.push(title);
        continue;
      }
      store.create(title, { dueDate, priority, effort });
      created.push(dueDate ? `${title}（${dueDate} 到期）` : title);
    }
    const parts: string[] = [];
    if (created.length > 0) parts.push(`已记下：${created.join("；")}。`);
    if (skipped.length > 0) parts.push(`「${skipped.join("」「")}」已经在清单里了，没有重复创建。`);
    const pendingCount = store.list().filter((task) => !task.done).length;
    parts.push(`当前共有 ${pendingCount} 条待办。`);
    return parts.join("");
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* 入口装配                                                            */
/* ------------------------------------------------------------------ */

export interface CreateReplyOptions {
  /** 注入模型客户端；显式传 null 表示只用规则模式（离线/测试）。 */
  client?: ChatClientLike | null;
  model?: string;
  /** 注入当前时间，便于测试。 */
  now?: () => Date;
}

/**
 * 组装智能体回复函数：有模型密钥时走 LLM 工具调用，失败或无密钥时降级到规则模式。
 */
export function createReply(
  tasks: TaskStore,
  options: CreateReplyOptions = {},
): (messages: ChatMessage[]) => Promise<string> {
  const ruleState: RuleState = { pendingChoice: null };
  let clientResolved = false;
  let client: ChatClientLike | null = null;

  function resolveClient(): ChatClientLike | null {
    if ("client" in options) return options.client ?? null;
    if (!clientResolved) {
      clientResolved = true;
      try {
        client = getModelClient() as unknown as ChatClientLike;
      } catch {
        console.warn("未检测到 DEEPSEEK_API_KEY，小明将以离线规则模式运行。");
        client = null;
      }
    }
    return client;
  }

  return async (messages: ChatMessage[]) => {
    const today = toDateString((options.now ?? (() => new Date()))());
    const last = messages.at(-1);

    const modelClient = resolveClient();
    if (modelClient && last) {
      try {
        return await replyWithModel(
          modelClient,
          options.model ?? defaultModel,
          tasks,
          messages,
          today,
        );
      } catch (error) {
        console.error("模型调用失败，降级到规则模式：", error);
        const fallback = last ? tryRuleReply(tasks, last.content, today, ruleState) : null;
        return fallback ?? "抱歉，模型服务暂时不可用，我现在只能处理简单的待办指令，稍后再试试。";
      }
    }

    const ruleReply = last ? tryRuleReply(tasks, last.content, today, ruleState) : null;
    return (
      ruleReply ??
      "我是小明，可以帮你记待办、看清单、标记完成或删除任务。比如说「帮我记一下买牛奶」，或者「今天有哪些任务到期？」。"
    );
  };
}
