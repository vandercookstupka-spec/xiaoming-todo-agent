import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const PRIORITIES = ["high", "medium", "low"] as const;
export const EFFORTS = ["S", "M", "L"] as const;

export interface SubTask {
  id: string;
  title: string;
  done: boolean;
}

// 落盘只强校验 id/title/done，其余字段宽松保留——旧版本或未来版本写入的扩展字段不应导致读取失败。
const storedTask = z.looseObject({ id: z.string(), title: z.string(), done: z.boolean() });
const taskList = z.array(storedTask);

/** 智能体使用的任务类型：在存储层宽松保留的基础上，约定扩展字段的形状。 */
export type Task = z.infer<typeof storedTask> & {
  dueDate?: string | null;
  priority?: (typeof PRIORITIES)[number];
  effort?: (typeof EFFORTS)[number];
  subtasks?: SubTask[];
};
// null 的 dueDate 表示清除截止日期。
type TaskChanges = Partial<
  Pick<Task, "title" | "done" | "dueDate" | "priority" | "effort" | "subtasks">
>;

export interface TaskStore {
  list(): Task[];
  create(title: string, extra?: Partial<Pick<Task, "dueDate" | "priority" | "effort">>): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
}

export function createSubTask(title: string): SubTask {
  return { id: randomUUID(), title, done: false };
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    create(title, extra = {}) {
      const task: Task = { id: randomUUID(), title, done: false, ...extra };
      save([...list(), task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      Object.assign(task, changes);
      // 显式置 null 的 dueDate 视为删除该字段，避免落盘 JSON 出现 null 噪音。
      if (task.dueDate === null) delete task.dueDate;
      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = list();
      const remaining = tasks.filter((task) => task.id !== id);
      if (remaining.length === tasks.length) return false;

      save(remaining);
      return true;
    },
  };
}
