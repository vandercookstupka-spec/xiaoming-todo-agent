import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createReply,
  executeTool,
  findMatches,
  parseChineseDueDate,
  titleSimilarity,
  toDateString,
  type ChatClientLike,
  type ChatMessage,
} from "./agent.ts";
import { createJsonTaskStore } from "./task-store.ts";

const TODAY = "2026-11-26"; // 周四
const fixedNow = () => new Date(TODAY + "T10:00:00");

async function withStore(run: (store: ReturnType<typeof createJsonTaskStore>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "agent-test-"));
  try {
    await run(createJsonTaskStore(join(directory, "tasks.json")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 规则模式的对话驱动：依次发送消息，返回每轮回复。 */
function createRuleConversation(store: ReturnType<typeof createJsonTaskStore>) {
  const reply = createReply(store, { client: null, now: fixedNow });
  const history: ChatMessage[] = [];
  return async function say(text: string): Promise<string> {
    history.push({ role: "user", content: text });
    const answer = await reply(history);
    history.push({ role: "assistant", content: answer });
    return answer;
  };
}

test("规则模式跑通验收对话：创建、查看、完成、删除", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);

    const first = await say("帮我记一下买牛奶");
    assert.match(first, /买牛奶/);
    assert.deepEqual(
      store.list().map((task) => task.title),
      ["买牛奶"],
    );

    await say("再记一条取快递");
    assert.deepEqual(
      store.list().map((task) => task.title),
      ["买牛奶", "取快递"],
    );

    const list = await say("我有哪些任务？");
    assert.match(list, /买牛奶/);
    assert.match(list, /取快递/);
    assert.match(list, /⬜/); // 能看出完成状态

    const done = await say("牛奶买好了");
    assert.match(done, /买牛奶/);
    const tasks = store.list();
    assert.equal(tasks.find((task) => task.title === "买牛奶")?.done, true);
    assert.equal(tasks.find((task) => task.title === "取快递")?.done, false);

    const removed = await say("取快递这条删掉吧");
    assert.match(removed, /取快递/);
    assert.deepEqual(
      store.list().map((task) => task.title),
      ["买牛奶"],
    );

    const finalList = await say("再给我看看清单");
    assert.match(finalList, /✅.*买牛奶|买牛奶/);
    assert.doesNotMatch(finalList, /取快递/);
  });
});

test("语序不同的完成表达也能匹配：「衣服洗好了」对应「洗衣服」", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    await say("帮我记一下洗衣服");
    const answer = await say("衣服洗好了");
    assert.match(answer, /洗衣服/);
    assert.equal(store.list()[0].done, true);
  });
});

test("标题歧义时要求用户确认，支持用序号选择", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    await say("帮我记一下给妈妈打电话");
    await say("帮我记一下给爸爸打电话");

    const ask = await say("电话打完了");
    assert.match(ask, /哪一条/);
    assert.match(ask, /给妈妈打电话/);
    assert.match(ask, /给爸爸打电话/);
    // 歧义时不应擅自修改
    assert.equal(store.list().filter((task) => task.done).length, 0);

    const confirmed = await say("第一个");
    assert.match(confirmed, /给妈妈打电话/);
    assert.equal(store.list().find((task) => task.title === "给妈妈打电话")?.done, true);
    assert.equal(store.list().find((task) => task.title === "给爸爸打电话")?.done, false);
  });
});

test("重复创建同名待办会被拦截", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    await say("帮我记一下买牛奶");
    const again = await say("帮我记一下买牛奶");
    assert.match(again, /已经在清单里/);
    assert.equal(store.list().length, 1);
  });
});

test("创建时解析中文相对日期与优先级", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    await say("提醒我明天交报告");
    await say("帮我记一下紧急的修水龙头");

    const report = store.list().find((task) => task.title === "交报告");
    assert.equal(report?.dueDate, "2026-11-27");
    const tap = store.list().find((task) => task.title === "修水龙头");
    assert.equal(tap?.priority, "high");
  });
});

test("回答今天到期与逾期的任务", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    await say("提醒我明天交报告");
    const answer = await say("今天有哪些任务到期？");
    assert.match(answer, /没有/);

    store.create("还信用卡", { dueDate: TODAY });
    store.create("缴水电费", { dueDate: "2026-11-20" });
    const due = await say("今天有哪些任务到期？");
    assert.match(due, /还信用卡/);
    assert.match(due, /缴水电费/);
    assert.match(due, /已逾期/);
    assert.doesNotMatch(due, /交报告/);
  });
});

test("完成已完成的任务、删除不存在的任务都有明确反馈", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    await say("帮我记一下买牛奶");
    await say("牛奶买好了");
    const again = await say("牛奶买好了");
    assert.match(again, /已经/);

    const missing = await say("把取快递删掉");
    assert.match(missing, /没有找到/);
  });
});

test("批量完成与清空清单", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    await say("帮我记一下买牛奶、取快递");
    assert.equal(store.list().length, 2);

    const all = await say("全部完成了");
    assert.match(all, /2/);
    assert.equal(store.list().filter((task) => task.done).length, 2);

    const cleared = await say("清空清单");
    assert.match(cleared, /2/);
    assert.equal(store.list().length, 0);
  });
});

test("未识别的消息会提示用法而不是静默", async () => {
  await withStore(async (store) => {
    const say = createRuleConversation(store);
    const answer = await say("今天天气怎么样");
    assert.match(answer, /待办|清单/);
  });
});

test("工具层：子任务的创建与完成，父任务完成时提醒未完成的子任务", async () => {
  await withStore(async (store) => {
    store.create("准备旅行");
    const added = executeTool(
      store,
      "add_subtasks",
      JSON.stringify({ parentQuery: "旅行", titles: ["订机票", "订酒店"] }),
      TODAY,
    );
    assert.equal(added.status, "ok");
    assert.equal(store.list()[0].subtasks?.length, 2);

    const doneSub = executeTool(
      store,
      "complete_subtask",
      JSON.stringify({ parentQuery: "旅行", subtaskQuery: "机票" }),
      TODAY,
    );
    assert.equal(doneSub.status, "ok");
    assert.equal(store.list()[0].subtasks?.find((sub) => sub.title === "订机票")?.done, true);

    const doneParent = executeTool(
      store,
      "complete_tasks",
      JSON.stringify({ query: "旅行" }),
      TODAY,
    );
    assert.equal(doneParent.status, "ok");
    assert.match(String(doneParent.warning), /订酒店/);
  });
});

test("工具层：update_task 支持修改与清除截止日期", async () => {
  await withStore(async (store) => {
    store.create("买牛奶", { dueDate: "2026-11-30" });
    const moved = executeTool(
      store,
      "update_task",
      JSON.stringify({ query: "牛奶", dueDate: "2026-12-01", priority: "high" }),
      TODAY,
    );
    assert.equal(moved.status, "ok");
    assert.equal(store.list()[0].dueDate, "2026-12-01");
    assert.equal(store.list()[0].priority, "high");

    executeTool(store, "update_task", JSON.stringify({ query: "牛奶", dueDate: null }), TODAY);
    assert.equal(store.list()[0].dueDate, undefined);
  });
});

test("工具层：模糊命中多条时返回候选而不是擅自操作", async () => {
  await withStore(async (store) => {
    store.create("给妈妈打电话");
    store.create("给爸爸打电话");
    const result = executeTool(store, "delete_tasks", JSON.stringify({ query: "电话" }), TODAY);
    assert.equal(result.status, "ambiguous");
    assert.equal((result.candidates as unknown[]).length, 2);
    assert.equal(store.list().length, 2); // 未删除
  });
});

test("LLM 模式：模型发起工具调用，结果回灌后生成回复", async () => {
  await withStore(async (store) => {
    const seen: Record<string, unknown>[] = [];
    const client: ChatClientLike = {
      chat: {
        completions: {
          async create(params) {
            seen.push(params);
            const messages = params.messages as Record<string, unknown>[];
            const toolResults = messages.filter((message) => message.role === "tool");
            if (toolResults.length === 0) {
              return {
                choices: [
                  {
                    message: {
                      content: null,
                      tool_calls: [
                        {
                          id: "call-1",
                          function: {
                            name: "add_tasks",
                            arguments: JSON.stringify({
                              items: [{ title: "买牛奶" }, { title: "取快递" }],
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              };
            }
            const result = JSON.parse(String(toolResults[0].content));
            assert.equal(result.status, "ok");
            assert.equal(result.created.length, 2);
            return { choices: [{ message: { content: "已记下买牛奶和取快递。" } }] };
          },
        },
      },
    };

    const reply = createReply(store, { client, model: "test-model", now: fixedNow });
    const answer = await reply([{ role: "user", content: "帮我记一下买牛奶和取快递" }]);
    assert.equal(answer, "已记下买牛奶和取快递。");
    assert.equal(store.list().length, 2);

    // 系统提示中包含当前日期与工具定义
    const request = seen[0];
    assert.ok(Array.isArray(request.tools));
    const system = (request.messages as { role: string; content: string }[])[0];
    assert.match(system.content, /2026-11-26/);
  });
});

test("LLM 模式：模型异常时降级到规则模式", async () => {
  await withStore(async (store) => {
    const client: ChatClientLike = {
      chat: {
        completions: {
          async create() {
            throw new Error("网络不可达");
          },
        },
      },
    };
    const reply = createReply(store, { client, now: fixedNow });
    const answer = await reply([{ role: "user", content: "帮我记一下买牛奶" }]);
    assert.match(answer, /买牛奶/);
    assert.equal(store.list().length, 1);
  });
});

test("匹配与日期工具函数", async () => {
  assert.equal(titleSimilarity("牛奶买", "买牛奶") >= 0.5, true);
  assert.equal(titleSimilarity("取快递", "买牛奶") < 0.5, true);

  await withStore(async (store) => {
    store.create("洗衣服");
    store.create("买牛奶");
    assert.deepEqual(
      findMatches(store.list(), "衣服洗").map((task) => task.title),
      ["洗衣服"],
    );
    assert.deepEqual(findMatches(store.list(), "不相关的东西"), []);
  });

  assert.equal(toDateString(new Date("2026-11-26T10:00:00")), "2026-11-26");
  assert.deepEqual(parseChineseDueDate("交报告明天", TODAY), {
    dueDate: "2026-11-27",
    cleaned: "交报告",
  });
  assert.deepEqual(parseChineseDueDate("12月25日聚会", TODAY), {
    dueDate: "2026-12-25",
    cleaned: "聚会",
  });
  // 今年的日期已过则顺推到明年
  assert.deepEqual(parseChineseDueDate("1月1日续费", TODAY), {
    dueDate: "2027-01-01",
    cleaned: "续费",
  });
  // 下周五：今天是周四
  assert.equal(parseChineseDueDate("周五交周报", TODAY).dueDate, "2026-11-27");
});
