import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chooseAutoThinking,
  conversationHasToolHistory,
  hasImageInput,
  messagePlainText,
} from "../apps/server/src/engine/auto-thinking.ts";
import { THINKING_OPTIONS } from "../packages/domain/src/composer.ts";

test("auto thinking keeps everyday requests on the fast route", () => {
  assert.equal(chooseAutoThinking("Reply with only: OK"), "fast");
  assert.equal(chooseAutoThinking("帮我写一封给客户的邮件，说明下周交付延期"), "fast");
  assert.equal(chooseAutoThinking("Translate this sentence into Chinese"), "fast");
  assert.equal(chooseAutoThinking(""), "fast");
  assert.equal(chooseAutoThinking("x".repeat(120)), "fast");
});

test("auto thinking escalates planning, analysis, coding and long multi-part requests", () => {
  assert.equal(chooseAutoThinking("帮我分析一下这个合同的风险"), "deep");
  assert.equal(chooseAutoThinking("Debug why the cloud build fails intermittently"), "deep");
  assert.equal(
    chooseAutoThinking("Compare these two pricing plans and recommend one with trade-offs"),
    "deep",
  );
  assert.equal(chooseAutoThinking("Write a Python script to rewrite CSV headers"), "deep");
  assert.equal(chooseAutoThinking("请逐步推理并证明这个结论"), "deep");
  assert.equal(chooseAutoThinking("x".repeat(300)), "deep");
  assert.equal(chooseAutoThinking("今天天气不错我们去公园散步".repeat(16)), "deep");
  assert.equal(
    chooseAutoThinking("Please handle all of these:\n1. Research vendors\n2. Compare prices\n3. Draft a plan"),
    "deep",
  );
  assert.equal(
    chooseAutoThinking(
      "We need a follow-up site visit next week and also confirm the budget before Friday.\n- check the invoice totals\n- confirm the delivery window\n- summarize the options for the team",
    ),
    "deep",
  );
  assert.equal(
    chooseAutoThinking("请帮我处理下面这些事项，并给我一个清晰的方案：\n" + "内容包括供应商对比、预算安排、时间计划、风险说明和后续跟进步骤。".repeat(3)),
    "deep",
  );
});

test("auto follow-ups inherit depth when the thread already did tool work", () => {
  assert.equal(chooseAutoThinking("继续"), "fast");
  assert.equal(chooseAutoThinking("继续", { hasToolHistory: true }), "deep");
  assert.equal(chooseAutoThinking("continue", { messageCount: 6 }), "deep");
  assert.equal(chooseAutoThinking("继续", { messageCount: 3 }), "fast");
});

test("auto thinking keeps image turns on a vision-capable route", () => {
  assert.equal(
    chooseAutoThinking("分析这张图表并比较两组数据的差异", {
      hasImages: true,
      deepSupportsVision: false,
    }),
    "balanced",
  );
  assert.equal(
    chooseAutoThinking("分析这张图表并比较两组数据的差异", {
      hasImages: true,
      deepSupportsVision: true,
    }),
    "deep",
  );
  assert.equal(
    chooseAutoThinking("What does this image say?", { hasImages: true, deepSupportsVision: false }),
    "fast",
  );
});

test("auto thinking helpers read text parts, image attachments and tool history", () => {
  assert.equal(
    messagePlainText([
      { type: "text", text: "Hello" },
      { type: "image", source: { type: "data", value: "abc" } },
    ]),
    "Hello",
  );
  assert.equal(hasImageInput("Hello", "Hello"), false);
  assert.equal(hasImageInput("x", "Attached files:\n- shot.png (image/png, artifact ID: 1)"), true);
  assert.equal(
    hasImageInput([{ type: "image_url", url: "https://example.com/a.png" }], ""),
    true,
  );
  assert.equal(conversationHasToolHistory([{ role: "user" }, { role: "assistant" }]), false);
  assert.equal(
    conversationHasToolHistory([{ role: "assistant", toolCalls: [{ id: "call-1" }] }]),
    true,
  );
  assert.equal(conversationHasToolHistory([{ role: "tool" }]), true);
});

test("composer offers Auto as the first thinking option", () => {
  assert.equal(THINKING_OPTIONS[0]?.id, "auto");
  assert.equal(THINKING_OPTIONS[0]?.label, "Auto");
});
