/**
 * 状态 → 老板可执行的操作（与 core FSM 转移表一致；越权或时机不对时服务端返回 409，界面如实显示原因）。
 */
export interface Action {
  readonly event: string;
  readonly label: string;
  /** 需要填写说明 */
  readonly note?: 'required' | 'optional';
  /** 答复类：显示“存入知识库”选项 */
  readonly kb?: boolean;
  readonly danger?: boolean;
  readonly primary?: boolean;
}

export function planActions(state: string): Action[] {
  switch (state) {
    case 'CREATED':
      return [{ event: 'BOSS_REQUEST', label: '交给协调 Agent 拆解', primary: true }];
    case 'PLAN_PENDING':
      return [
        { event: 'PLAN_APPROVED', label: '批准计划', primary: true },
        { event: 'REPLAN_REQUESTED', label: '要求重做计划', note: 'required' },
        { event: 'BOSS_CANCEL', label: '取消计划', danger: true },
      ];
    case 'AWAITING_BOSS':
      return [
        { event: 'BOSS_ANSWERED', label: '答复协调 Agent', note: 'required', kb: true, primary: true },
        { event: 'BOSS_CANCEL', label: '取消计划', danger: true },
      ];
    case 'EXECUTING':
      return [
        { event: 'BOSS_ABANDON', label: '放弃（保留已完成部分待验收）', danger: true },
        { event: 'BOSS_CANCEL', label: '取消计划', danger: true },
      ];
    case 'READY_FOR_BOSS':
      return [
        { event: 'BOSS_MERGE_CONFIRMED', label: '确认合并', primary: true },
        { event: 'BOSS_SENT_BACK', label: '打回', note: 'required' },
      ];
    default:
      return [];
  }
}

export function taskActions(state: string, reviewer: string): Action[] {
  const cancel: Action = { event: 'BOSS_CANCEL', label: '取消任务', danger: true };
  switch (state) {
    case 'APPROVAL_PENDING':
      return [
        { event: 'APPROVAL_ALLOWED', label: '允许', primary: true },
        { event: 'APPROVAL_DENIED', label: '拒绝', note: 'optional', danger: true },
      ];
    case 'NEEDS_INPUT':
      return [{ event: 'BOSS_ANSWERED', label: '回答', note: 'required', kb: true, primary: true }, cancel];
    case 'RUNNING':
      return [{ event: 'BOSS_INTERRUPT', label: '打断并纠正', note: 'required' }, cancel];
    case 'MERGE_CONFLICT':
      return [
        { event: 'CONFLICT_REWORK', label: '让 Bot 解决冲突', primary: true },
        { event: 'CONFLICT_RESOLVED_BY_BOSS', label: '我已手动解决' },
        cancel,
      ];
    case 'STALE':
      return [{ event: 'STALE_REDO', label: '基于新集成分支重做', primary: true }, { event: 'SKIP', label: '跳过' }, cancel];
    case 'BLOCKED':
      return [{ event: 'RETRY', label: '附说明重试', note: 'optional', primary: true }, { event: 'SKIP', label: '跳过' }, cancel];
    case 'RATE_LIMITED':
    case 'TIMED_OUT':
    case 'FAILED':
    case 'INTERRUPTED':
      return [{ event: 'RETRY', label: '重试', note: 'optional', primary: true }, cancel];
    case 'REVIEWING':
      // 直派任务的验收走 /review 接口，不在这里
      return reviewer === 'boss' ? [cancel] : [];
    case 'COMPLETED':
    case 'CANCELLED':
      return [];
    default:
      return [cancel];
  }
}

export const STATE_LABEL: Readonly<Record<string, string>> = {
  CREATED: '新建',
  PLANNING: '拆解中',
  PLAN_PENDING: '待批准',
  AWAITING_BOSS: '等你答复',
  EXECUTING: '执行中',
  READY_FOR_BOSS: '待验收合并',
  MERGED: '已合并',
  CANCELLED: '已取消',
  FAILED: '失败',
  PENDING: '等依赖',
  QUEUED: '排队中',
  RUNNING: '进行中',
  APPROVAL_PENDING: '待审批',
  NEEDS_INPUT: '有问题',
  BLOCKED: '卡住了',
  RATE_LIMITED: '限流',
  TIMED_OUT: '超时',
  INTERRUPTED: '中断',
  VERIFYING: '验证中',
  REVIEWING: '验收中',
  MERGE_CONFLICT: '合并冲突',
  STALE: '需重做',
  COMPLETED: '完成',
};

/** 状态的颜色分组（CSS 类名后缀） */
export function stateTone(state: string): 'done' | 'active' | 'attention' | 'bad' | 'idle' {
  if (['MERGED', 'COMPLETED'].includes(state)) return 'done';
  if (['CANCELLED'].includes(state)) return 'idle';
  if (['FAILED', 'TIMED_OUT', 'MERGE_CONFLICT'].includes(state)) return 'bad';
  if (['PLAN_PENDING', 'AWAITING_BOSS', 'READY_FOR_BOSS', 'APPROVAL_PENDING', 'NEEDS_INPUT', 'BLOCKED', 'RATE_LIMITED', 'INTERRUPTED', 'STALE'].includes(state)) return 'attention';
  if (['PLANNING', 'EXECUTING', 'QUEUED', 'RUNNING', 'VERIFYING', 'REVIEWING'].includes(state)) return 'active';
  return 'idle';
}
