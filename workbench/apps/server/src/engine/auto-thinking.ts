export type EffectiveThinking = "fast" | "balanced" | "deep";

const DEEP_SIGNAL = new RegExp(
  [
    "\\b(?:step[- ]by[- ]step|think (?:hard|deeply|carefully)|reason(?:ing)?|prove|derive|plan|roadmap|strategy|strategic|architecture|analy[sz]e|analysis|research|investigate|debug|troubleshoot|diagnose|audit|review|compare|comparison|evaluate|assess|trade-?offs?|pros and cons|root cause|deep dive|optimi[sz]e|refactor|benchmark|migrate|implement|forecast|calculate|contract|compliance|legal|security review|threat model|cost analysis|code review|write (?:a |some )?(?:code|script|program|function|component|app|website|tool|report|proposal|plan)|create (?:a |an )?(?:plan|app|website|tool|script|report|proposal|strategy)|design (?:a |an )?(?:plan|system|architecture|app|website|strategy)|(?:write|build|create|implement|debug|fix|refactor|optimi[sz]e|test|review)\\b.{0,40}\\b(?:code|script|program|function|component|app|website|api|sql|query|regex|python|javascript|typescript|bash|shell|docker))\\b",
    "规划|计划|方案|策略|架构|设计(?:一个|个|方案|系统|架构)|分析|研究|调研|调查|排查|调试|诊断|审查|审计|复盘|评估|比较|对比|利弊|优缺点|权衡|根因|深入|仔细|一步步|逐步|推理|证明|推导|优化|重构|基准|迁移|实现|开发|构建|写(?:一份|个)?(?:报告|方案|计划|论文|文章|代码|脚本|程序|合同)|代码|脚本|计算|预测|建模|合同|合规|法律|风险|安全漏洞|电脑|终端|命令行|运行|执行|导出|写入|创建文件",
  ].join("|"),
  "i",
);

const FOLLOW_UP =
  /^(?:继续|接着|然后呢|下一步|继续吧|好的?[，,\s]*继续)|^(?:continue|go on|keep going|proceed|resume)\b/i;

type MessageLike = { role?: string; content?: unknown; toolCalls?: unknown };

/** Plain text of an AG-UI message, including text parts but not binary payloads. */
export function messagePlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) return String(part.text ?? "");
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** True when the latest turn carries an image part or an attached image file. */
export function hasImageInput(content: unknown, text: string): boolean {
  if (
    Array.isArray(content) &&
    content.some(
      (part) =>
        part &&
        typeof part === "object" &&
        "type" in part &&
        (part.type === "image" || part.type === "image_url" || part.type === "binary"),
    )
  )
    return true;
  return /\(image\/[a-z0-9.+-]+/i.test(text) || /\[Image attached:/i.test(text);
}

export function conversationHasToolHistory(messages: readonly MessageLike[]): boolean {
  return messages.some(
    (message) =>
      message.role === "tool" ||
      (Array.isArray(message.toolCalls) && message.toolCalls.length > 0),
  );
}

function weightedLength(text: string): number {
  const cjk = text.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  return text.length + cjk * 0.6;
}

/**
 * Auto mode: everyday prompts stay on the low-latency route, while planning,
 * analysis, coding and long multi-part requests escalate to the stronger model.
 * Image turns stay on the vision-capable model when the deep model lacks vision.
 */
export function chooseAutoThinking(
  text: string,
  options: {
    hasImages?: boolean;
    deepSupportsVision?: boolean;
    hasToolHistory?: boolean;
    messageCount?: number;
  } = {},
): EffectiveThinking {
  const prompt = text.replace(/\s+/g, " ").trim();
  if (!prompt) return "fast";
  const weight = weightedLength(prompt);
  const lines = text.split(/\r?\n/).filter((line) => line.trim()).length;
  const listItems = (text.match(/(?:^|\n)\s*(?:\d+[.)、]|[-*•])\s+/g) ?? []).length;
  const deep =
    weight >= 260 ||
    (lines >= 4 && weight >= 120) ||
    (listItems >= 3 && weight >= 80) ||
    DEEP_SIGNAL.test(prompt) ||
    (FOLLOW_UP.test(prompt) &&
      ((options.hasToolHistory ?? false) || (options.messageCount ?? 0) >= 4));
  if (!deep) return "fast";
  if (options.hasImages && options.deepSupportsVision === false) return "balanced";
  return "deep";
}
