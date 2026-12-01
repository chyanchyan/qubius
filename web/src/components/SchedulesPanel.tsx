import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { isTextOnlyProviderKind } from "../api";
import {
  formatCronPreviewTime,
  nextCronPreview,
  resolveCronTimeZone,
  resolvePreviewZone,
} from "../cron-preview";
import {
  SCHEDULE_EFFORTS,
  createSchedule,
  deleteSchedule,
  getScheduleSettings,
  getSchedules,
  runSchedule,
  updateSchedule,
  type Schedule,
  type ScheduleEffort,
  type ScheduleSettings,
  type CreateScheduleInput,
  type SchedulePatch,
} from "../api-schedules";
import {
  effortLabel,
  effortOptionLabel,
  formatIntervalMinutes,
  formatMessageFullTime,
  formatRelativeTime,
} from "../format";
import { Notice, useDialogs } from "../ui";
import { useNow } from "../useNow";
import { writeClipboard } from "../clipboard";
import "./SchedulesPanel.css";

const MIN_INTERVAL = 5;
const MAX_INTERVAL = 10_080;
const DEFAULT_INTERVAL = 1_440;
const REFRESH_MS = 30_000;
/** 相对时间每分钟刷新一次就够；页面隐藏时 useNow 会自动停表。 */
const NOW_REFRESH_MS = 60_000;

const MIN_AUTO_PAUSE = 1;
const MAX_AUTO_PAUSE = 20;
const DEFAULT_AUTO_PAUSE = 5;
const DEFAULT_CRON = "0 9 * * 1-5";
const DEFAULT_CRON_TIMEZONE = "Asia/Shanghai";

/** 常用 IANA 时区；也可以直接输入其它名称，"local" 表示服务器本地时区。 */
const CRON_TIMEZONES = [
  "local",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "UTC",
  "Europe/London",
  "America/New_York",
];

/** 常用 cron 预设；点击后直接写入表单。 */
const CRON_PRESETS: Array<{ expr: string; label: string }> = [
  { expr: "0 9 * * 1-5", label: "工作日 9:00" },
  { expr: "0 9 * * *", label: "每天 9:00" },
  { expr: "*/30 * * * *", label: "每 30 分钟" },
  { expr: "0 * * * *", label: "每小时" },
  { expr: "0 9 * * 1", label: "每周一 9:00" },
];

/** 常用间隔预设；写入的是分钟数，展示交给 formatIntervalMinutes。 */
const INTERVAL_PRESETS: Array<{ minutes: number; label: string }> = [
  { minutes: 5, label: "5 分钟" },
  { minutes: 60, label: "1 小时" },
  { minutes: 360, label: "6 小时" },
  { minutes: 1_440, label: "每天" },
  { minutes: 10_080, label: "每周" },
];

interface FormState {
  prompt: string;
  providerId: string;
  model: string;
  effort: ScheduleEffort;
  trigger: "interval" | "cron";
  intervalMinutes: string;
  cron: string;
  cronTimezone: string;
  skipIfRunning: boolean;
  autoPauseAfter: string;
}

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  return fallback;
}

/** 运行历史里的报错默认压到两行；点一下展开，触屏也能看完整文本。 */
function HistoryError({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <button
      type="button"
      className="text-btn sched-history-error"
      data-expanded={expanded}
      aria-expanded={expanded}
      title={expanded ? undefined : text}
      onClick={() => setExpanded((current) => !current)}
    >
      {text}
    </button>
  );
}

/** webhook URL 固定在当前页面 origin 下；token 只在开启后返回。 */
function webhookUrl(token: string): string {
  return `${window.location.origin}/api/hooks/schedules/${token}`;
}

// BoardPage 每次 SSE 推送都会重渲染；props 在两次推送之间不变，用 memo 跳过多余的重新渲染。
export const SchedulesPanel = memo(function SchedulesPanel({ projectId, go }: { projectId: string; go?: (to: string) => void }) {
  const dialogs = useDialogs();
  const now = useNow(NOW_REFRESH_MS);
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  /** 服务端自身 IANA 时区；用于把 local 预览算成服务器时区。旧服务端没有该字段时为 null。 */
  const [serverTimeZone, setServerTimeZone] = useState<string | null>(null);
  const [settings, setSettings] = useState<ScheduleSettings | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  // 按操作 key 记录在途请求（create、`${id}:run` 等）；每个 finally 只清自己的 key，
  // 且任一写操作在途时就禁用所有写按钮，避免互相覆盖导致重复提交。
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const busyAnywhere = busy.size > 0;
  /** 供 await 对话框之后同步复查，避免确认期间状态已变化。 */
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = busyAnywhere;
  }, [busyAnywhere]);
  const [form, setForm] = useState<FormState>({
    prompt: "",
    providerId: "",
    model: "",
    effort: "high",
    trigger: "interval",
    intervalMinutes: String(DEFAULT_INTERVAL),
    cron: DEFAULT_CRON,
    cronTimezone: DEFAULT_CRON_TIMEZONE,
    skipIfRunning: false,
    autoPauseAfter: String(DEFAULT_AUTO_PAUSE),
  });
  const effortTouched = useRef(false);
  /** 用户是否在当前表单里手动改过内容；切换编辑对象前据此确认。 */
  const formDirty = useRef(false);
  const mounted = useRef(true);
  // 旧请求返回时如果已经有更新的请求发出，就不要用旧数据覆盖新列表。
  const seqRef = useRef(0);
  /** 正在编辑的任务 id；null 表示新增。 */
  const [editingId, setEditingId] = useState<string | null>(null);
  /** 哪些任务的 webhook URL 被临时展开显示。 */
  const [revealedWebhooks, setRevealedWebhooks] = useState<Set<string>>(() => new Set());
  /** 刚复制过的任务 id，用于在该行原地反馈「已复制」。 */
  const [copiedWebhookId, setCopiedWebhookId] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const scheduleData = await getSchedules(projectId);
      if (!mounted.current || seq !== seqRef.current) return;
      setSchedules(scheduleData.schedules);
      setServerTimeZone(scheduleData.timeZone ?? null);
      setError("");
    } catch (reason) {
      if (!mounted.current || seq !== seqRef.current) return;
      setError(errorText(reason, "无法读取定时任务"));
    }
  }, [projectId]);

  // 设置只在设置页改动；挂载和切回页面时连同定时任务一起读取，轮询时只取定时任务。
  const refreshAll = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const [scheduleData, settingsData] = await Promise.all([getSchedules(projectId), getScheduleSettings()]);
      if (!mounted.current || seq !== seqRef.current) return;
      setSchedules(scheduleData.schedules);
      setServerTimeZone(scheduleData.timeZone ?? null);
      setSettings(settingsData);
      setForm((current) => {
        // 定时任务建的是普通会话，不接纯文本接口（agy）。
        const available = settingsData.providers.filter((item) => !isTextOnlyProviderKind(item.kind));
        const provider = available.find((item) => item.id === current.providerId) ?? available[0];
        if (!provider) return current;
        const model = provider.models.includes(current.model) ? current.model : provider.models[0] ?? "";
        return {
          ...current,
          providerId: provider.id,
          model,
          effort: effortTouched.current ? current.effort : settingsData.effort,
        };
      });
      setError("");
    } catch (reason) {
      if (!mounted.current || seq !== seqRef.current) return;
      setError(errorText(reason, "无法读取定时任务"));
    }
  }, [projectId]);

  useEffect(() => {
    mounted.current = true;
    void refreshAll();
    const timer = window.setInterval(() => {
      // 隐藏时浏览器还会触发挥调，但页面不可见就没必要发请求；切回来时下面会立即刷新。
      if (document.visibilityState === "hidden") return;
      void refresh();
    }, REFRESH_MS);
    const onVisible = (): void => {
      if (document.visibilityState === "visible") void refreshAll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh, refreshAll]);

  const providers = (settings?.providers ?? []).filter((item) => !isTextOnlyProviderKind(item.kind));
  const currentProvider = providers.find((item) => item.id === form.providerId);
  const intervalMinutesValue = Number(form.intervalMinutes);
  const intervalLabel = formatIntervalMinutes(intervalMinutesValue);
  const editingSchedule = editingId ? schedules?.find((item) => item.id === editingId) ?? null : null;
  /** 当前时区不在常用列表里时，select 走「自定义」分支并显示文本输入。 */
  const timezoneIsCustom = !CRON_TIMEZONES.includes(form.cronTimezone);

  // Cron 表单实时预览：本地解析并算出下一次运行时间，不依赖服务端往返。
  // local 必须按服务器时区解释；旧服务端没有 timeZone 字段时降级为浏览器时区并明确标注。
  const cronPreview = useMemo<{ text: string; error: boolean } | null>(() => {
    if (form.trigger !== "cron") return null;
    const expression = form.cron.trim();
    if (!expression) return { text: "cron 表达式不能为空", error: true };
    const zoneChoice = resolvePreviewZone(form.cronTimezone, serverTimeZone);
    try {
      const next = nextCronPreview(expression, zoneChoice.zone, new Date(now));
      const zoneName = resolveCronTimeZone(zoneChoice.zone);
      const zoneNote = zoneChoice.usesServerTimeZone
        ? `服务器时区 ${zoneName}`
        : zoneChoice.degraded
          ? `按浏览器时区 ${zoneName}，仅供参考`
          : zoneName;
      return {
        text: `下一次运行（预览）：${formatCronPreviewTime(next, zoneChoice.zone)}（${zoneNote}）`,
        error: false,
      };
    } catch (error) {
      return {
        text: `cron 无效：${error instanceof Error ? error.message : "表达式不合法"}`,
        error: true,
      };
    }
  }, [form.trigger, form.cron, form.cronTimezone, now, serverTimeZone]);

  function markBusy(key: string): void {
    setBusy((current) => {
      if (current.has(key)) return current;
      const next = new Set(current);
      next.add(key);
      return next;
    });
  }

  function clearBusy(key: string): void {
    setBusy((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }

  function chooseProvider(providerId: string): void {
    const provider = providers.find((item) => item.id === providerId);
    setForm((current) => ({ ...current, providerId, model: provider?.models[0] ?? "" }));
  }

  /** 恢复成「新增」时的默认表单；编辑取消或保存后调用。 */
  function resetForm(): void {
    effortTouched.current = false;
    formDirty.current = false;
    const provider = providers[0];
    setForm({
      prompt: "",
      providerId: provider?.id ?? "",
      model: provider?.models[0] ?? "",
      effort: settings?.effort ?? "high",
      trigger: "interval",
      intervalMinutes: String(DEFAULT_INTERVAL),
      cron: DEFAULT_CRON,
      cronTimezone: DEFAULT_CRON_TIMEZONE,
      skipIfRunning: false,
      autoPauseAfter: String(DEFAULT_AUTO_PAUSE),
    });
  }

  /** 把已有任务的配置填进表单并进入编辑态；接口/模型/effort 只读展示，不进 patch。 */
  async function beginEdit(schedule: Schedule): Promise<void> {
    // 正在改 A 又点 B 的「编辑」时，先确认放弃未保存内容，避免静默覆盖。
    if (formDirty.current) {
      const confirmed = await dialogs.confirm({
        title: "放弃未保存的修改",
        message: `当前表单有未保存的修改，切换编辑「${schedule.prompt.split("\n")[0] || "这条定时任务"}」会丢弃它们。`,
        confirmLabel: "放弃修改",
        danger: true,
      });
      if (!confirmed || !mounted.current) return;
    }
    formDirty.current = false;
    effortTouched.current = true;
    setEditingId(schedule.id);
    setForm({
      prompt: schedule.prompt,
      providerId: schedule.providerId,
      model: schedule.model,
      effort: schedule.effort,
      trigger: schedule.cron ? "cron" : "interval",
      intervalMinutes: String(schedule.intervalMinutes ?? DEFAULT_INTERVAL),
      cron: schedule.cron ?? DEFAULT_CRON,
      cronTimezone: schedule.cronTimezone ?? (schedule.cron ? "local" : DEFAULT_CRON_TIMEZONE),
      skipIfRunning: schedule.skipIfRunning === true,
      autoPauseAfter: String(schedule.autoPauseAfter ?? DEFAULT_AUTO_PAUSE),
    });
    setError("");
    setNote("");
  }

  function cancelEdit(): void {
    setEditingId(null);
    resetForm();
    setError("");
    setNote("");
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busyAnywhere) return;
    const prompt = form.prompt.trim();
    if (!prompt) {
      setError("prompt 不能为空");
      return;
    }
    const autoPauseAfter = Number(form.autoPauseAfter);
    if (!Number.isInteger(autoPauseAfter) || autoPauseAfter < MIN_AUTO_PAUSE || autoPauseAfter > MAX_AUTO_PAUSE) {
      setError(`自动暂停次数必须是 ${MIN_AUTO_PAUSE} 到 ${MAX_AUTO_PAUSE} 的整数`);
      return;
    }
    const cron = form.cron.trim();
    const intervalMinutes = Number(form.intervalMinutes);
    if (form.trigger === "interval") {
      if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_INTERVAL || intervalMinutes > MAX_INTERVAL) {
        setError(`间隔必须是 ${MIN_INTERVAL} 到 ${MAX_INTERVAL} 分钟的整数`);
        return;
      }
    } else if (!cron) {
      setError("cron 表达式不能为空");
      return;
    } else if (cron.split(/\s+/).length !== 5) {
      setError("cron 表达式必须是 5 段：分 时 日 月 周");
      return;
    } else if (cronPreview?.error) {
      // 本地预览已经解析失败；直接拦住，避免提交到服务端才报错。
      setError(cronPreview.text);
      return;
    }

    if (editingId) {
      // 只提交 SchedulePatch 支持的字段；接口/模型/effort 不在 patch 里。
      // cron 切回固定间隔时显式传 null，服务端才会清掉旧的 cron。
      const patch: SchedulePatch = {
        prompt,
        skipIfRunning: form.skipIfRunning,
        autoPauseAfter,
        ...(form.trigger === "cron"
          ? { cron, cronTimezone: form.cronTimezone.trim() || "local" }
          : { cron: null, intervalMinutes }),
      };
      const key = `${editingId}:edit`;
      // 让所有在途 GET 失效，避免它们稍后覆盖这次写操作的结果。
      seqRef.current += 1;
      markBusy(key);
      setError("");
      setNote("");
      try {
        const data = await updateSchedule(projectId, editingId, patch);
        // 写期间可能又发起了轮询 GET；响应回来再推进序号，作废那次旧快照。
        seqRef.current += 1;
        setSchedules((current) => current?.map((item) => (item.id === editingId ? data.schedule : item)) ?? null);
        setEditingId(null);
        resetForm();
        setNote("已保存修改");
        await refresh();
      } catch (reason) {
        setError(errorText(reason, "保存定时任务失败"));
      } finally {
        clearBusy(key);
      }
      return;
    }

    const provider = providers.find((item) => item.id === form.providerId);
    if (!provider) {
      setError("先在设置里添加一套接口配置");
      return;
    }
    const model = form.model || provider.models[0] || "";
    if (!model) {
      setError("这套配置还没有模型，先在设置里添加");
      return;
    }
    const payload: CreateScheduleInput = {
      prompt,
      providerId: provider.id,
      model,
      effort: form.effort,
      skipIfRunning: form.skipIfRunning,
      autoPauseAfter,
      ...(form.trigger === "cron"
        ? { cron, cronTimezone: form.cronTimezone.trim() || "local" }
        : { intervalMinutes }),
    };
    const key = "create";
    markBusy(key);
    setError("");
    setNote("");
    try {
      await createSchedule(projectId, payload);
      setForm((current) => ({ ...current, prompt: "" }));
      formDirty.current = false;
      setNote("已添加定时任务");
      await refresh();
    } catch (reason) {
      setError(errorText(reason, "创建定时任务失败"));
    } finally {
      clearBusy(key);
    }
  }

  async function onToggle(schedule: Schedule): Promise<void> {
    if (busyAnywhere) return;
    // 让所有在途 GET 失效，避免它们稍后覆盖这次写操作的结果。
    seqRef.current += 1;
    const key = `${schedule.id}:toggle`;
    markBusy(key);
    setError("");
    try {
      const data = await updateSchedule(projectId, schedule.id, { enabled: !schedule.enabled });
      // 作废写期间发起的轮询 GET，避免旧快照把开关状态回滚。
      seqRef.current += 1;
      setSchedules((current) => current?.map((item) => (item.id === schedule.id ? data.schedule : item)) ?? null);
    } catch (reason) {
      setError(errorText(reason, "更新定时任务失败"));
    } finally {
      clearBusy(key);
    }
  }

  async function onRemove(schedule: Schedule): Promise<void> {
    if (busyAnywhere) return;
    const label = schedule.prompt.split("\n")[0] || "这条定时任务";
    const confirmed = await dialogs.confirm({
      title: "删除定时任务",
      message: `确定删除「${label}」吗？已经创建的对话不会受影响。`,
      confirmLabel: "删除",
      danger: true,
    });
    // 对话框打开期间状态可能已变化：确认后再复查一次，避免重复/过期删除。
    if (!confirmed || !mounted.current || busyRef.current) return;
    // 让所有在途 GET 失效，避免它们稍后把刚删掉的条目又写回列表。
    seqRef.current += 1;
    const key = `${schedule.id}:delete`;
    markBusy(key);
    setError("");
    try {
      await deleteSchedule(projectId, schedule.id);
      // 作废写期间发起的轮询 GET，避免旧快照把已删除的条目写回列表。
      seqRef.current += 1;
      setSchedules((current) => current?.filter((item) => item.id !== schedule.id) ?? null);
      // 正在编辑这条任务时删掉它，就退回新增表单，避免继续提交到已不存在的 id。
      if (editingId === schedule.id) {
        setEditingId(null);
        resetForm();
      }
    } catch (reason) {
      setError(errorText(reason, "删除定时任务失败"));
    } finally {
      clearBusy(key);
    }
  }

  async function onRun(schedule: Schedule): Promise<void> {
    if (busyAnywhere) return;
    const key = `${schedule.id}:run`;
    markBusy(key);
    setError("");
    setNote("");
    try {
      const data = await runSchedule(projectId, schedule.id);
      if (data.sessionId && go) {
        go(`/sessions/${data.sessionId}`);
        return;
      }
      setNote(data.sessionId ? "已开始运行，稍后可在对话列表查看" : "已运行");
      await refresh();
    } catch (reason) {
      setError(errorText(reason, "运行定时任务失败"));
    } finally {
      clearBusy(key);
    }
  }

  /** webhook 相关写操作共用一套在途标记与错误处理。 */
  async function applySchedulePatch(
    schedule: Schedule,
    patch: SchedulePatch,
    action: string,
    failure: string,
  ): Promise<boolean> {
    if (busyAnywhere) return false;
    // 让所有在途 GET 失效，避免它们稍后覆盖这次写操作的结果。
    seqRef.current += 1;
    const key = `${schedule.id}:${action}`;
    markBusy(key);
    setError("");
    try {
      const data = await updateSchedule(projectId, schedule.id, patch);
      // 作废写期间发起的轮询 GET，避免旧快照覆盖本次写结果。
      seqRef.current += 1;
      setSchedules((current) => current?.map((item) => (item.id === schedule.id ? data.schedule : item)) ?? null);
      return true;
    } catch (reason) {
      setError(errorText(reason, failure));
      return false;
    } finally {
      clearBusy(key);
    }
  }

  async function onToggleWebhook(schedule: Schedule): Promise<void> {
    await applySchedulePatch(
      schedule,
      { webhookEnabled: schedule.webhookEnabled !== true },
      "webhook",
      "更新 webhook 失败",
    );
  }

  async function onToggleIncludePayload(schedule: Schedule): Promise<void> {
    await applySchedulePatch(
      schedule,
      { webhookIncludePayload: schedule.webhookIncludePayload !== true },
      "webhook-payload",
      "更新 webhook 设置失败",
    );
  }

  async function onCopyWebhook(schedule: Schedule): Promise<void> {
    const token = schedule.webhookToken;
    if (!token) return;
    const ok = await writeClipboard(webhookUrl(token));
    if (!mounted.current) return;
    if (!ok) {
      setError("复制失败，请手动选中复制");
      return;
    }
    setNote("已复制 webhook URL");
    // 在该行原地反馈 2 秒，避免只依赖面板顶部的提示。
    setCopiedWebhookId(schedule.id);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null;
      if (mounted.current) setCopiedWebhookId(null);
    }, 2_000);
  }

  function toggleWebhookVisibility(id: string): void {
    setRevealedWebhooks((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function onRotateWebhook(schedule: Schedule): Promise<void> {
    if (busyAnywhere) return;
    const confirmed = await dialogs.confirm({
      title: "轮换 webhook URL",
      message: "轮换后旧 URL 立即失效，外部调用方需要改用新地址。",
      confirmLabel: "轮换",
      danger: true,
    });
    if (!confirmed || !mounted.current || busyRef.current) return;
    const ok = await applySchedulePatch(
      schedule,
      { rotateWebhookToken: true },
      "webhook-rotate",
      "轮换 webhook 失败",
    );
    if (ok) setNote("已轮换 webhook URL，旧地址已失效");
  }

  return (
    <section className="schedules" aria-label="定时任务">
      <div className="sched-head">
        <strong>定时任务</strong>
        <span className="muted">按间隔或 cron 自动用固定 prompt 新开对话</span>
      </div>

      {settings && providers.length === 0 && (
        <Notice tone="warn">
          还没有接口配置，定时任务无法运行。
          {go && (
            <>
              {" "}
              <button type="button" className="text-btn" onClick={() => go("/settings")}>去设置里添加</button>
            </>
          )}
        </Notice>
      )}

      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
      {note && <Notice tone="success" onDismiss={() => setNote("")}>{note}</Notice>}

      {schedules === null && <p className="muted">正在读取定时任务…</p>}
      {schedules && schedules.length === 0 && <p className="muted">还没有定时任务。</p>}
      {schedules && schedules.length > 0 && (
        <div className="sched-list">
          {schedules.map((schedule) => {
            const provider = providers.find((item) => item.id === schedule.providerId);
            return (
              <article key={schedule.id} className="sched-item" data-off={!schedule.enabled}>
                <div className="sched-item-head">
                  <strong className="sched-title">{schedule.prompt.split("\n")[0]}</strong>
                  <label className="sched-toggle">
                    <input
                      type="checkbox"
                      checked={schedule.enabled}
                      disabled={busyAnywhere}
                      onChange={() => void onToggle(schedule)}
                    />
                    启用
                  </label>
                </div>
                <p className="sched-meta">
                  {provider?.name ?? schedule.providerId} · {schedule.model} · {effortLabel(schedule.effort)} ·{" "}
                  {schedule.cron ? (
                    <span title={`cron ${schedule.cron}（${schedule.cronTimezone ?? "local"}）`}>
                      Cron <code className="sched-cron">{schedule.cron}</code>
                      {" · "}
                      {schedule.cronTimezone ?? "local"}
                    </span>
                  ) : (
                    <span title={`${schedule.intervalMinutes ?? 0} 分钟`}>
                      {formatIntervalMinutes(schedule.intervalMinutes ?? 0) || `每 ${schedule.intervalMinutes ?? 0} 分钟`}
                    </span>
                  )}
                </p>
                <p className="sched-meta">
                  {schedule.enabled ? (
                    <>
                      下次运行：
                      <time
                        dateTime={schedule.nextRunAt || undefined}
                        title={formatMessageFullTime(schedule.nextRunAt) || schedule.nextRunAt}
                      >
                        {formatRelativeTime(schedule.nextRunAt, now) || schedule.nextRunAt}
                      </time>
                    </>
                  ) : (
                    <span>已暂停，不再按计划运行</span>
                  )}
                  {schedule.lastRunAt && (
                    <>
                      {" · 上次运行："}
                      <time
                        dateTime={schedule.lastRunAt}
                        title={formatMessageFullTime(schedule.lastRunAt) || schedule.lastRunAt}
                      >
                        {formatRelativeTime(schedule.lastRunAt, now) || schedule.lastRunAt}
                      </time>
                    </>
                  )}
                </p>
                {schedule.lastError && (
                  <Notice tone="error" className="sched-error">上次失败：{schedule.lastError}</Notice>
                )}
                {schedule.pausedReason && (
                  <Notice
                    tone="warn"
                    className="sched-error"
                    action={{
                      label: schedule.enabled ? "停用" : "重新启用",
                      busy: busy.has(`${schedule.id}:toggle`),
                      onClick: () => void onToggle(schedule),
                    }}
                  >
                    {schedule.pausedReason}
                  </Notice>
                )}
                {schedule.history && schedule.history.length > 0 && (
                  <div className="sched-history" aria-label="最近运行历史">
                    <span className="sched-meta">最近运行：</span>
                    <ul>
                      {schedule.history.slice(-5).reverse().map((run, index) => (
                        <li key={`${run.at}-${index}`}>
                          <span
                            className="sched-history-status"
                            data-tone={run.skipped ? "skip" : run.ok ? "ok" : "error"}
                          >
                            {run.skipped ? "跳过" : run.ok ? "成功" : "失败"}
                          </span>
                          <time dateTime={run.at} title={formatMessageFullTime(run.at) || run.at}>
                            {formatRelativeTime(run.at, now) || run.at}
                          </time>
                          {run.error && <HistoryError text={run.error} />}
                          {run.sessionId && go && (
                            <button
                              type="button"
                              className="text-btn sched-history-link"
                              onClick={() => go(`/sessions/${run.sessionId}`)}
                            >
                              查看对话
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="sched-webhook">
                  <label className="sched-toggle">
                    <input
                      type="checkbox"
                      checked={schedule.webhookEnabled === true}
                      disabled={busyAnywhere}
                      onChange={() => void onToggleWebhook(schedule)}
                    />
                    Webhook 触发
                  </label>
                  {schedule.webhookEnabled === true && schedule.webhookToken && (
                    <>
                      <div className="sched-webhook-url">
                        <code
                          title={
                            revealedWebhooks.has(schedule.id)
                              ? webhookUrl(schedule.webhookToken)
                              : "点击「显示」查看完整 URL"
                          }
                        >
                          {revealedWebhooks.has(schedule.id)
                            ? webhookUrl(schedule.webhookToken)
                            : `…/api/hooks/schedules/…${schedule.webhookToken.slice(-6)}`}
                        </code>
                        <button
                          type="button"
                          className="text-btn"
                          aria-pressed={revealedWebhooks.has(schedule.id)}
                          onClick={() => toggleWebhookVisibility(schedule.id)}
                        >
                          {revealedWebhooks.has(schedule.id) ? "隐藏" : "显示"}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void onCopyWebhook(schedule)}
                        >
                          复制
                        </button>
                        {copiedWebhookId === schedule.id && (
                          <span className="sched-copied" role="status">已复制</span>
                        )}
                        <button
                          type="button"
                          className="text-btn"
                          disabled={busyAnywhere}
                          onClick={() => void onRotateWebhook(schedule)}
                        >
                          轮换
                        </button>
                      </div>
                      <label className="sched-toggle">
                        <input
                          type="checkbox"
                          checked={schedule.webhookIncludePayload === true}
                          disabled={busyAnywhere}
                          onChange={() => void onToggleIncludePayload(schedule)}
                        />
                        把请求体附在 prompt 后面（外部事件内容会标注为不可信输入）
                      </label>
                      {schedule.webhookIncludePayload === true && (
                        <p className="sched-meta sched-warning">
                          外部事件内容不可信，可能包含针对 agent 的诱导指令。建议把这条任务绑定到权限受限的项目，
                          不要与 bypassPermissions 一起使用；任务能改文件或执行命令时，外部内容可能被用来越权操作。
                        </p>
                      )}
                    </>
                  )}
                  <p className="sched-meta">
                    {schedule.webhookEnabled === true
                      ? schedule.enabled
                        ? "外部 POST 到这个 URL 会触发一次运行；关闭后 URL 不再可用。"
                        : "当前任务已暂停，Webhook 暂不生效；重新启用后才会触发运行。"
                      : "开启后生成一个只属于这条任务的 webhook URL。"}
                  </p>
                </div>
                <div className="actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={busyAnywhere || !schedule.enabled}
                    title={schedule.enabled ? undefined : "先启用这条定时任务"}
                    onClick={() => void onRun(schedule)}
                  >
                    立即运行
                  </button>
                  <button
                    type="button"
                    className="text-btn"
                    disabled={busyAnywhere}
                    onClick={() => void beginEdit(schedule)}
                  >
                    编辑
                  </button>
                  <button type="button" className="text-btn danger" disabled={busyAnywhere} onClick={() => void onRemove(schedule)}>
                    删除
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {settings && providers.length > 0 && (
        <form
          className="stack sched-form"
          onSubmit={(event) => void onSubmit(event)}
          // 任何输入/选择都算手动修改；用于切换编辑对象前确认放弃。
          onInput={() => {
            formDirty.current = true;
          }}
        >
          <div className="sched-form-head">
            <strong>{editingId ? "编辑定时任务" : "新增定时任务"}</strong>
            {editingId && (
              <button
                type="button"
                className="text-btn"
                disabled={busyAnywhere}
                onClick={cancelEdit}
              >
                取消编辑
              </button>
            )}
          </div>
          <label className="field">
            prompt
            <textarea
              className="sched-textarea"
              value={form.prompt}
              rows={4}
              maxLength={5_000}
              placeholder="每次到点都用这段文字新建一个对话"
              onChange={(event) => setForm((current) => ({ ...current, prompt: event.target.value }))}
            />
          </label>
          {editingId ? (
            <p className="sched-meta sched-edit-locked">
              接口 {providers.find((item) => item.id === (editingSchedule?.providerId ?? form.providerId))?.name
                ?? editingSchedule?.providerId
                ?? form.providerId}
              {" · "}
              模型 {editingSchedule?.model ?? form.model}
              {" · "}
              {effortLabel(editingSchedule?.effort ?? form.effort)}
              <br />
              接口、模型和 effort 需删除重建后修改。
            </p>
          ) : (
            <>
              <label className="field">
                接口
                <select value={form.providerId} onChange={(event) => chooseProvider(event.target.value)}>
                  {providers.map((provider) => (
                    <option key={provider.id} value={provider.id}>{provider.name}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                模型
                <select value={form.model} onChange={(event) => setForm((current) => ({ ...current, model: event.target.value }))}>
                  {(currentProvider?.models ?? []).map((model) => (
                    <option key={model} value={model}>{model}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                effort
                <select
                  value={form.effort}
                  onChange={(event) => {
                    effortTouched.current = true;
                    setForm((current) => ({ ...current, effort: event.target.value as ScheduleEffort }));
                  }}
                >
                  {SCHEDULE_EFFORTS.map((item) => (
                    <option key={item} value={item}>{effortOptionLabel(item)}</option>
                  ))}
                </select>
              </label>
            </>
          )}
          <div className="field">
            触发方式
            <div className="sched-presets" role="group" aria-label="触发方式">
              <button
                type="button"
                className="btn sched-preset"
                data-on={form.trigger === "interval"}
                aria-pressed={form.trigger === "interval"}
                onClick={() => {
                  formDirty.current = true;
                  setForm((current) => ({ ...current, trigger: "interval" }));
                }}
              >
                固定间隔
              </button>
              <button
                type="button"
                className="btn sched-preset"
                data-on={form.trigger === "cron"}
                aria-pressed={form.trigger === "cron"}
                onClick={() => {
                  formDirty.current = true;
                  setForm((current) => ({ ...current, trigger: "cron" }));
                }}
              >
                Cron
              </button>
            </div>
          </div>
          {form.trigger === "interval" ? (
            <>
              <label className="field">
                间隔（分钟，{MIN_INTERVAL}–{MAX_INTERVAL}）
                <input
                  type="number"
                  min={MIN_INTERVAL}
                  max={MAX_INTERVAL}
                  step={1}
                  value={form.intervalMinutes}
                  onChange={(event) => setForm((current) => ({ ...current, intervalMinutes: event.target.value }))}
                />
              </label>
              <div className="sched-presets" role="group" aria-label="常用间隔">
                {INTERVAL_PRESETS.map((preset) => (
                  <button
                    key={preset.minutes}
                    type="button"
                    className="btn sched-preset"
                    data-on={intervalMinutesValue === preset.minutes}
                    aria-pressed={intervalMinutesValue === preset.minutes}
                    onClick={() => {
                      formDirty.current = true;
                      setForm((current) => ({ ...current, intervalMinutes: String(preset.minutes) }));
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <p className="sched-meta sched-interval-hint" role="status">
                {intervalLabel
                  ? `当前：${intervalLabel}（${intervalMinutesValue} 分钟）`
                  : `请输入 ${MIN_INTERVAL}–${MAX_INTERVAL} 之间的分钟数`}
              </p>
            </>
          ) : (
            <>
              <label className="field">
                cron（分 时 日 月 周）
                <input
                  value={form.cron}
                  placeholder="0 9 * * 1-5"
                  spellCheck={false}
                  onChange={(event) => setForm((current) => ({ ...current, cron: event.target.value }))}
                />
              </label>
              <div className="sched-presets" role="group" aria-label="常用 cron">
                {CRON_PRESETS.map((preset) => (
                  <button
                    key={preset.expr}
                    type="button"
                    className="btn sched-preset"
                    data-on={form.cron.trim() === preset.expr}
                    aria-pressed={form.cron.trim() === preset.expr}
                    onClick={() => {
                      formDirty.current = true;
                      setForm((current) => ({ ...current, cron: preset.expr }));
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <label className="field">
                时区
                <select
                  value={timezoneIsCustom ? "__custom" : form.cronTimezone}
                  onChange={(event) => {
                    const value = event.target.value;
                    // 选「自定义」时清空当前值，让下面的文本输入成为实际来源。
                    setForm((current) => ({
                      ...current,
                      cronTimezone: value === "__custom" ? "" : value,
                    }));
                  }}
                >
                  {CRON_TIMEZONES.map((timeZone) => (
                    <option key={timeZone} value={timeZone}>{timeZone}</option>
                  ))}
                  <option value="__custom">
                    {timezoneIsCustom ? `自定义（${form.cronTimezone || "输入 IANA 名称"}）` : "自定义…"}
                  </option>
                </select>
              </label>
              {timezoneIsCustom && (
                <label className="field">
                  时区名称（IANA 或 local）
                  <input
                    value={form.cronTimezone}
                    placeholder="Asia/Shanghai"
                    spellCheck={false}
                    onChange={(event) => setForm((current) => ({ ...current, cronTimezone: event.target.value }))}
                  />
                </label>
              )}
              <p
                className={`sched-meta sched-interval-hint${cronPreview?.error ? " sched-preview-error" : ""}`}
                role="status"
              >
                {cronPreview?.text ?? "请输入 cron 表达式。"}
              </p>
            </>
          )}
          <label className="field">
            连续失败自动暂停（{MIN_AUTO_PAUSE}–{MAX_AUTO_PAUSE} 次）
            <input
              type="number"
              min={MIN_AUTO_PAUSE}
              max={MAX_AUTO_PAUSE}
              step={1}
              value={form.autoPauseAfter}
              onChange={(event) => setForm((current) => ({ ...current, autoPauseAfter: event.target.value }))}
            />
          </label>
          <label className="sched-toggle sched-skip">
            <input
              type="checkbox"
              checked={form.skipIfRunning}
              onChange={(event) => setForm((current) => ({ ...current, skipIfRunning: event.target.checked }))}
            />
            上一次的会话仍在运行（排队/执行/等待输入）时跳过本次
          </label>
          <div className="actions">
            <button className="btn-primary" disabled={busyAnywhere}>
              {editingId
                ? busy.has(`${editingId}:edit`)
                  ? "保存中…"
                  : "保存修改"
                : busy.has("create")
                  ? "添加中…"
                  : "添加"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
});
