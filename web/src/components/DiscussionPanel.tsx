import { useState } from "react";
import {
  EFFORTS,
  type DiscussionKind,
  type DiscussionParticipant,
  type DiscussionState,
  type DiscussionSubtaskState,
  type Effort,
  type Provider,
  type Session,
} from "../api";
import { effortOptionLabel } from "../format";
import "./DiscussionPanel.css";

/**
 * 多模型讨论的参与模型列表。
 *
 * 切到讨论模式就显示：用户添加若干行（接口 / 模型 / effort），点「开始讨论」
 * 后服务端依次调用这些模型。发送消息只决定本轮主题，不会自动开始；讨论结束
 * 后面板保留上一次的参与者，可以直接修改后再讨论一轮。会话还没有讨论状态
 * 时也能显示（对当前对话随时开始）。
 */

/** 与服务端 MAX_DISCUSSION_PARTICIPANTS 保持一致。 */
const MAX_PARTICIPANTS = 8;
/** 与服务端 DEFAULT_DISCUSSION_ROUNDS / MAX_DISCUSSION_ROUNDS 保持一致。 */
const DEFAULT_ROUNDS = 3;
const MAX_ROUNDS = 10;

const KIND_LABEL: Record<DiscussionKind, string> = {
  decompose: "拆分",
  answer: "回答",
  review: "审阅",
  rebuttal: "答辩",
  final: "最终结论",
};

interface Row {
  key: number;
  providerId: string;
  model: string;
  effort: Effort;
}

let nextRowKey = 1;

/** 与服务端 http.ts 的参与者名称上限保持一致。 */
const MAX_PARTICIPANT_NAME = 40;

/** 把基础名裁到 suffix 之外还能放下的长度，保证结果不超过服务端上限。 */
function fitParticipantName(base: string, suffix: string): string {
  const room = Math.max(0, MAX_PARTICIPANT_NAME - suffix.length);
  return `${base.slice(0, room)}${suffix}`;
}

/**
 * 生成参与讨论的显示名。
 *
 * 服务端允许参与者重名（同一模型可配不同接口/effort 各加一行），但讨论记录、
 * 进度和子任务里只有 name 可用来区分。默认沿用模型名，出现重复时按行序加
 * `#1`、`#2`，保证同一讨论里的名字唯一。服务端限制 name 最多 40 字符，
 * 长模型名要截断基础名后再加后缀，否则会被 400 拒绝。
 */
export function participantNames(models: readonly string[]): string[] {
  const totals = new Map<string, number>();
  for (const model of models) {
    const name = model.trim() || "未选择模型";
    totals.set(name, (totals.get(name) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const used = new Set<string>();
  return models.map((model) => {
    const name = model.trim() || "未选择模型";
    const duplicate = (totals.get(name) ?? 0) > 1;
    let ordinal = 0;
    if (duplicate) {
      ordinal = (seen.get(name) ?? 0) + 1;
      seen.set(name, ordinal);
    }
    let candidate = fitParticipantName(name, duplicate ? ` #${ordinal}` : "");
    // 模型名本身可能长得像生成出来的后缀（如 "gpt #1"）或截断后撞名，
    // 再兜底加短后缀保证唯一；后缀同样受 40 字符上限约束。
    let salt = 2;
    while (used.has(candidate)) {
      candidate = fitParticipantName(
        name,
        duplicate ? ` #${ordinal} (${salt})` : ` (${salt})`,
      );
      salt += 1;
    }
    used.add(candidate);
    return candidate;
  });
}

function defaultRow(providers: Provider[], effort: Effort): Row {
  const provider = providers[0];
  const model = provider?.models[0] ?? "";
  return {
    key: nextRowKey++,
    providerId: provider?.id ?? "",
    model,
    effort,
  };
}

function rowsFromSession(session: Session, providers: Provider[]): Row[] {
  const saved = session.discussion?.participants ?? [];
  if (saved.length === 0) return [];
  return saved.map((participant) => ({
    key: nextRowKey++,
    providerId: participant.providerId,
    model: participant.model,
    effort: participant.effort,
  }));
}

/** 某一行可选的接口配置：当前保存的 provider 已从设置里删除时补一个占位项。 */
function providerOptions(row: Row, providers: Provider[]): Array<{ id: string; label: string; models: string[] }> {
  const options = providers.map((provider) => ({
    id: provider.id,
    label: provider.name,
    models: provider.models,
  }));
  if (row.providerId && !options.some((provider) => provider.id === row.providerId)) {
    options.unshift({ id: row.providerId, label: "已删除的接口", models: [row.model] });
  }
  return options;
}

/** 并行讨论里一个子任务的状态文案；没有正在发言时显示阶段。 */
function subtaskStatusText(
  subtask: DiscussionSubtaskState,
  participants: DiscussionParticipant[],
): string {
  if (subtask.phase === "running") {
    const active = subtask.activeIndex === undefined ? undefined : participants[subtask.activeIndex];
    const kind = subtask.activeKind ? KIND_LABEL[subtask.activeKind] : "";
    const round = subtask.round > 1 ? `第 ${subtask.round} 轮 · ` : "";
    if (active && kind) return `${round}${active.name} ${kind}中…`;
    return "准备中…";
  }
  if (subtask.phase === "completed") {
    return subtask.agreed === false ? "已完成 · 仍有分歧" : "已完成";
  }
  if (subtask.phase === "failed") return subtask.error ? `失败：${subtask.error}` : "失败";
  return "已停止";
}

function statusText(discussion: DiscussionState | undefined, parallel: boolean): string {
  if (!discussion) return "添加参与讨论的模型后开始";
  if (discussion.phase === "setup") return "添加参与讨论的模型后开始";
  if (discussion.phase === "running") {
    if (parallel) {
      if (discussion.integrating) {
        const active = discussion.participants[discussion.activeIndex ?? -1];
        const kind = discussion.activeKind ? KIND_LABEL[discussion.activeKind] : "发言";
        const round = discussion.round > 0 ? `第 ${discussion.round} 轮 · ` : "";
        return `集成讨论 · ${round}${active ? `${active.name} ${kind}中…` : "准备中…"}`;
      }
      const subtasks = discussion.subtasks ?? [];
      if (subtasks.length === 0) {
        // 拆分不可靠时会退回普通讨论，这时还没有子任务，按普通进度显示。
        if (discussion.activeKind && discussion.activeIndex !== undefined) {
          const active = discussion.participants[discussion.activeIndex];
          const kind = KIND_LABEL[discussion.activeKind];
          const round = discussion.round > 0 ? `第 ${discussion.round} 轮 · ` : "";
          return `${round}${active ? `${active.name} ${kind}中…` : "准备中…"}`;
        }
        const lead = discussion.participants[0];
        return lead ? `${lead.name} 正在拆分主题…` : "正在拆分主题…";
      }
      const done = subtasks.filter((item) => item.phase !== "running").length;
      return `并行讨论 · ${done}/${subtasks.length} 个子任务完成`;
    }
    const active = discussion.participants[discussion.activeIndex ?? -1];
    const kind = discussion.activeKind ? KIND_LABEL[discussion.activeKind] : "发言";
    const round = discussion.round > 0 ? `第 ${discussion.round} 轮 · ` : "";
    return `${round}${active ? `${active.name} ${kind}中…` : "准备中…"}`;
  }
  if (discussion.phase === "completed") {
    const prefix = parallel ? "并行讨论完成" : "讨论完成";
    if (parallel && (discussion.subtasks ?? []).some((item) => item.phase === "failed")) {
      return `${prefix} · 部分子任务失败`;
    }
    return discussion.agreed === false ? `${prefix} · 仍有分歧` : `${prefix} · 所有模型达成一致`;
  }
  if (discussion.phase === "stopped") return parallel ? "并行讨论已停止" : "讨论已停止";
  return discussion.error ? `讨论失败：${discussion.error}` : "讨论失败";
}

export function DiscussionPanel({
  session,
  providers,
  mode,
  onStart,
  onError,
}: {
  session: Session;
  providers: Provider[];
  /**
   * 发送区当前选的讨论模式：discuss / dis-prl 决定本轮怎么组织；空串表示
   * 切到了别的工作流（面板只在讨论运行中显示），此时沿用上次的策略。
   */
  mode: "discuss" | "dis-prl" | "";
  onStart: (
    participants: DiscussionParticipant[],
    skill: "discuss" | "dis-prl",
    maxRounds: number,
  ) => Promise<void>;
  onError: (message: string) => void;
}) {
  const discussion = session.discussion;
  const [rows, setRows] = useState<Row[]>(() => rowsFromSession(session, providers));
  const [rounds, setRounds] = useState(() => session.discussion?.maxRounds ?? DEFAULT_ROUNDS);
  const [starting, setStarting] = useState(false);
  const phase = discussion?.phase ?? "setup";
  // 运行中按实际策略展示进度；配置/重跑时跟随发送区当前模式。
  const parallel = discussion?.phase === "running"
    ? discussion.strategy === "parallel"
    : mode === "dis-prl";
  const subtasks = discussion?.subtasks ?? [];

  function addRow() {
    setRows((current) => {
      if (current.length >= MAX_PARTICIPANTS) return current;
      return [...current, defaultRow(providers, session.effort)];
    });
  }

  function patchRow(key: number, patch: Partial<Row>) {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function removeRow(key: number) {
    setRows((current) => current.filter((row) => row.key !== key));
  }

  async function start() {
    if (starting) return;
    if (rows.length === 0) {
      onError("请先添加参与讨论的模型");
      return;
    }
    const names = participantNames(rows.map((row) => row.model));
    const participants: DiscussionParticipant[] = rows.map((row, index) => {
      const provider = providers.find((item) => item.id === row.providerId);
      return {
        name: names[index] ?? row.model,
        providerId: row.providerId,
        providerName: provider?.name ?? "已删除的接口",
        model: row.model,
        effort: row.effort,
      };
    });
    setStarting(true);
    try {
      await onStart(participants, parallel ? "dis-prl" : "discuss", rounds);
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : "无法开始讨论");
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="discussion-panel" data-phase={phase}>
      <div className="discussion-head">
        <span className="discussion-title">{parallel ? "并行讨论" : "多模型讨论"}</span>
        <span className="discussion-status" data-state={phase}>{statusText(discussion, parallel)}</span>
      </div>
      {discussion?.phase === "running" ? (
        parallel && subtasks.length > 0 ? (
          <ol className="discussion-running discussion-subtasks">
            {subtasks.map((subtask) => (
              <li
                key={subtask.index}
                className="discussion-running-item"
                data-phase={subtask.phase}
                data-active={subtask.phase === "running" || undefined}
              >
                <span className="discussion-index">{subtask.index}</span>
                <span className="discussion-running-name">{subtask.title}</span>
                <span className="discussion-running-kind">{subtaskStatusText(subtask, discussion.participants)}</span>
              </li>
            ))}
          </ol>
        ) : (
          <ol className="discussion-running">
            {discussion.participants.map((participant, index) => (
              <li
                key={`${participant.name}:${index}`}
                className="discussion-running-item"
                data-active={discussion.activeIndex === index || undefined}
              >
                <span className="discussion-index">{index + 1}</span>
                <span className="discussion-running-name">{participant.name}</span>
                <span className="discussion-running-model">{participant.model} · {effortOptionLabel(participant.effort)}</span>
                {discussion.activeIndex === index && discussion.activeKind && (
                  <span className="discussion-running-kind">{KIND_LABEL[discussion.activeKind]}中</span>
                )}
              </li>
            ))}
          </ol>
        )
      ) : (
        <>
          {rows.length === 0 ? (
            <p className="discussion-empty">
              {providers.length === 0
                ? "还没有可用的接口配置，先到设置页添加接口和模型。"
                : "还没有参与模型。添加一行，选择接口、模型和 effort。"}
            </p>
          ) : (
            <div className="discussion-rows">
              {rows.map((row, index) => {
                const options = providerOptions(row, providers);
                const models = options.find((provider) => provider.id === row.providerId)?.models ?? [];
                return (
                  <div className="discussion-row" key={row.key}>
                    <span className="discussion-index">{index + 1}</span>
                    {options.length > 1 && (
                      <select
                        className="discussion-select"
                        value={row.providerId}
                        aria-label={`第 ${index + 1} 个模型的接口`}
                        onChange={(event) => {
                          const provider = options.find((item) => item.id === event.target.value);
                          patchRow(row.key, {
                            providerId: event.target.value,
                            model: provider?.models[0] ?? "",
                          });
                        }}
                      >
                        {options.map((provider) => (
                          <option key={provider.id} value={provider.id}>{provider.label}</option>
                        ))}
                      </select>
                    )}
                    <select
                      className="discussion-select"
                      value={row.model}
                      aria-label={`第 ${index + 1} 个模型的模型`}
                      onChange={(event) => patchRow(row.key, { model: event.target.value })}
                    >
                      {models.length === 0 && <option value={row.model}>{row.model || "没有模型"}</option>}
                      {models.map((model) => (
                        <option key={model} value={model}>{model}</option>
                      ))}
                    </select>
                    <select
                      className="discussion-select discussion-effort"
                      value={row.effort}
                      aria-label={`第 ${index + 1} 个模型的思考强度`}
                      onChange={(event) => patchRow(row.key, { effort: event.target.value as Effort })}
                    >
                      {EFFORTS.map((effort) => (
                        <option key={effort} value={effort}>{effortOptionLabel(effort)}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="discussion-remove"
                      aria-label={`删除第 ${index + 1} 个模型`}
                      disabled={starting}
                      onClick={() => removeRow(row.key)}
                    >×</button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="discussion-actions">
            <button
              type="button"
              className="discussion-add"
              disabled={starting || providers.length === 0 || rows.length >= MAX_PARTICIPANTS}
              onClick={addRow}
            >添加模型</button>
            <label className="discussion-rounds">
              <span>轮数</span>
              <select
                className="discussion-select"
                value={rounds}
                disabled={starting}
                aria-label="讨论轮数上限"
                onChange={(event) => setRounds(Number(event.target.value))}
              >
                {Array.from({ length: MAX_ROUNDS }, (_, index) => index + 1).map((value) => (
                  <option key={value} value={value}>{value}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="discussion-start"
              disabled={starting || rows.length === 0}
              onClick={() => void start()}
            >
              {starting
                ? "正在开始…"
                : phase === "setup"
                  ? (parallel ? "开始并行讨论" : "开始讨论")
                  : (parallel ? "重新并行讨论" : "重新讨论")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
