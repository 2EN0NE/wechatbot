/**
 * 历史会话检索（纯逻辑，无 IO / 无 pi 运行时依赖）。
 *
 * 微信端 `/history <自然语言>` 用它给候选打分：中文按二元组、英文/数字按词切，
 * IDF 加权（说得越普遍的词越不值钱），取分数最高的若干条。全部在本地算，不联网、
 * 不调模型，结果可复现——同一份会话文本配同一个查询，永远得到同一个排序。
 *
 * 只做排序，不读文件：会话文本由调用方从 `SessionManager.list()` 的 `allMessagesText`
 * 传入（pi 已经只收 user / assistant 文本）。
 */

/** 候选上限（ADR-0022）：最多给 5 条，与微信可恢复名单同量级。 */
export const HISTORY_RESULT_LIMIT = 5;

/** 命中片段长度上限（字符）：够判断「为什么命中」，又不至于把整段旧对话搬到微信。 */
export const SNIPPET_WIDTH = 30;

export interface SearchCandidate {
  /** 会话身份（会话文件路径）。 */
  path: string;
  /** 展示名或首句，参与打分。 */
  label: string;
  /** 会话正文（pi 口径：只含 user / assistant 文本）。 */
  text: string;
  /** 最近活跃时间（毫秒），仅用于同分兜底排序。 */
  modifiedAt: number;
}

export interface SearchHit {
  candidate: SearchCandidate;
  score: number;
  /** 命中的词条（去重、保持出现顺序），供日志与调试用，不发给用户。 */
  matched: string[];
  /** 首个命中处附近的片段，用于菜单展示。 */
  snippet: string;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * 把查询切成词条：中文取相邻二字组（单字查询保留单字），英文/数字取长度 ≥ 2 的小写词。
 * 中文没有空格，二元组是在不引入分词器的前提下最经得起用的近似。
 */
export function tokenizeQuery(query: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const push = (token: string) => {
    if (!token || seen.has(token)) return;
    seen.add(token);
    tokens.push(token);
  };

  // 先整体按非字母数字切开，再在每段里分别挑出中文与拉丁部分。
  for (const chunk of query.split(/[^\p{L}\p{N}]+/u)) {
    if (!chunk) continue;
    let cjkRun = "";
    let latinRun = "";
    const flushCjk = () => {
      if (cjkRun.length >= 2) {
        for (let i = 0; i + 1 < cjkRun.length; i++) push(cjkRun.slice(i, i + 2));
      } else if (cjkRun.length === 1) {
        push(cjkRun);
      }
      cjkRun = "";
    };
    const flushLatin = () => {
      if (latinRun.length >= 2) push(latinRun.toLowerCase());
      latinRun = "";
    };
    for (const char of chunk) {
      if (CJK.test(char)) {
        flushLatin();
        cjkRun += char;
      } else {
        flushCjk();
        latinRun += char;
      }
    }
    flushCjk();
    flushLatin();
  }
  return tokens;
}

/** 首个命中处附近的片段；都没命中时返回空串（不编造上下文）。 */
export function snippetAround(text: string, tokens: ReadonlyArray<string>): string {
  if (!text || tokens.length === 0) return "";
  const lower = text.toLowerCase();
  let at = -1;
  let hitToken = "";
  for (const token of tokens) {
    const index = lower.indexOf(token);
    if (index === -1) continue;
    if (at === -1 || index < at) {
      at = index;
      hitToken = token;
    }
  }
  if (at === -1) return "";
  const half = Math.max(0, Math.floor((SNIPPET_WIDTH - hitToken.length) / 2));
  const start = Math.max(0, at - half);
  const end = Math.min(text.length, start + SNIPPET_WIDTH);
  const piece = text.slice(start, end).replace(/\s+/g, " ").trim();
  if (!piece) return "";
  return `${start > 0 ? "…" : ""}${piece}${end < text.length ? "…" : ""}`;
}

/** 词条的饱和词频：出现一次就很像相关，再多也不该线性放大。 */
function saturate(tf: number): number {
  return tf / (tf + 1);
}

/** 长会话不该因为「什么词都有」而通吃：按长度做温和惩罚。 */
function lengthPenalty(textLength: number): number {
  return 1 + Math.log10(1 + textLength / 2000);
}

/**
 * 打分并排序：只返回命中过的候选（分数 > 0），最多 `limit` 条。
 * 同分时最近活跃的在前；再同则按路径稳定排序，避免每次渲染抖动。
 */
export function rankSessions(
  query: string,
  candidates: ReadonlyArray<SearchCandidate>,
  limit = HISTORY_RESULT_LIMIT,
): SearchHit[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0 || candidates.length === 0) return [];

  // 预先把「展示名 + 正文」小写展开一次：打分时要反复扫，别在每个词上重做。
  const rows = candidates.map((candidate) => ({
    candidate,
    label: candidate.label.toLowerCase(),
    text: `${candidate.label}\n${candidate.text}`.toLowerCase(),
    textLength: candidate.text.length,
  }));

  // df 用于 IDF：在多少条会话里出现过这个词。全部都有 → 权重趋近 1，只有一条有 → 权重最高。
  const df = new Map<string, number>();
  for (const token of tokens) {
    let count = 0;
    for (const row of rows) if (row.text.includes(token)) count++;
    df.set(token, count);
  }
  const total = candidates.length;

  const hits: SearchHit[] = [];
  for (const { candidate, label, text, textLength } of rows) {
    let score = 0;
    const matched: string[] = [];
    for (const token of tokens) {
      const tf = countOccurrences(text, token);
      if (tf === 0) continue;
      const idf = Math.log((total + 1) / ((df.get(token) ?? 0) + 0.5)) + 1;
      // 展示名里出现算加强信号：名字本来就是这条会话的自我描述。
      const labelBonus = label.includes(token) ? 1.5 : 1;
      score += idf * saturate(tf) * labelBonus;
      matched.push(token);
    }
    if (score <= 0) continue;
    hits.push({
      candidate,
      score: score / lengthPenalty(textLength),
      matched,
      snippet: snippetAround(candidate.text, matched),
    });
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      b.candidate.modifiedAt - a.candidate.modifiedAt ||
      a.candidate.path.localeCompare(b.candidate.path),
  );
  return hits.slice(0, Math.max(0, limit));
}

/** 计次：用 indexOf 递增扫描，避免为每个词构造正则。 */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) return count;
    count++;
    from = index + needle.length;
  }
}
