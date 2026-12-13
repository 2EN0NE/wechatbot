/**
 * 微信端命令分类（纯逻辑，无 IO / 无 pi 运行时依赖）。
 *
 * 命令分两类（见 docs/adr/0007-command-passthrough.md）：
 *  - 原生命令：桥重实现的 pi 能力（stop/esc、compact、reload、new、resume、archive、history、
 *    refresh、status、help）。
 *  - 插件命令：pi 的 skill / prompt / 扩展命令，按名字穿透。
 */

export type NativeCommandId =
  | "stop"
  | "compact"
  | "reload"
  | "new"
  | "resume"
  | "archive"
  | "history"
  | "refresh"
  | "status"
  | "help";

export interface NativeCommand {
  id: NativeCommandId;
  /** 精确匹配的触发词（已小写），含斜杠与裸词形式。 */
  tokens: string[];
  /** 豁免命令：始终可用、不可在 /wechat-setting 中关闭。 */
  exempt: boolean;
  description: string;
}

export const NATIVE_COMMANDS: NativeCommand[] = [
  {
    id: "stop",
    tokens: ["stop", "/stop", "esc", "/esc"],
    exempt: true,
    description: "中止当前轮次",
  },
  {
    id: "compact",
    tokens: ["/compact"],
    exempt: true,
    description: "压缩上下文",
  },
  {
    id: "reload",
    tokens: ["/reload"],
    // 豁免：手机上改完配置、换了扩展也要能应用；reload 不产生对话、不花上下文。
    exempt: true,
    description: "重载扩展 / 技能 / 命令（等同 pi 的 /reload）",
  },
  { id: "new", tokens: ["/new"], exempt: true, description: "开启新会话" },
  {
    id: "resume",
    tokens: ["/resume"],
    // 豁免：名单满额时只能靠归档腾位，关掉这两条会让 /new 彻底不可用（ADR-0018）。
    exempt: true,
    description: "切换到名单内其它会话",
  },
  {
    id: "archive",
    tokens: ["/archive"],
    exempt: true,
    description: "归档当前会话（从微信名单移除）",
  },
  {
    id: "history",
    tokens: ["/history"],
    // 豁免：与 /resume、/archive 同属会话导航，也是名单满额时的逃生口（ADR-0022）。
    exempt: true,
    description: "用一句话搜索历史会话（不给参数就列最近 5 个）",
  },
  {
    id: "refresh",
    tokens: ["/refresh"],
    // 不豁免、默认开（ADR-0026 D6）：它是把没送到手机的回复取回来的入口，
    // 默认关等于没做；但仍留在面板里可关，维持「非豁免命令一律可关」。
    exempt: false,
    description: "补发未送达的回复（推送失败的那些；在微信里发任何消息也会顺带补发）",
  },
  {
    id: "status",
    tokens: ["/status"],
    exempt: false,
    description: "查询模型 / token / 成本",
  },
  { id: "help", tokens: ["/help"], exempt: false, description: "命令清单" },
];

export function nativeCommandById(id: NativeCommandId): NativeCommand {
  return NATIVE_COMMANDS.find((c) => c.id === id)!;
}

export type PluginSource = "skill" | "prompt" | "extension";

export type CommandIntent =
  /** `args` 只有需要自然语言参数的导航空命令（当前是 /history）会带上。 */
  | { kind: "native"; id: NativeCommandId; args?: string }
  | { kind: "plugin"; name: string; source: PluginSource; raw: string }
  | { kind: "message"; raw: string };

/**
 * 分类一条入站微信文本。
 * @param pluginSources 已知插件命令名（小写）→ 来源。由 pi.getCommands() 构建。
 */
export function classifyCommand(
  rawText: string,
  pluginSources: ReadonlyMap<string, PluginSource>,
): CommandIntent {
  const raw = rawText.trim();
  const lower = raw.toLowerCase();
  for (const cmd of NATIVE_COMMANDS) {
    if (cmd.tokens.includes(lower)) return { kind: "native", id: cmd.id };
  }
  // 带自然语言参数的原生命令：`/history 上周聊的信用卡额度`。只认「命令 + 空格 + 内容」，
  // 且只有 /history 收参数——其它命令多写一个字就是普通正文，不去猜。
  if (lower.startsWith("/history ") || lower.startsWith("/history\t")) {
    const args = raw.slice("/history".length).trim();
    if (args) return { kind: "native", id: "history", args };
    return { kind: "native", id: "history" };
  }
  if (lower.startsWith("/")) {
    const space = lower.indexOf(" ");
    const name = space === -1 ? lower.slice(1) : lower.slice(1, space);
    const source = pluginSources.get(name);
    if (source) return { kind: "plugin", name, source, raw };
  }
  return { kind: "message", raw };
}
