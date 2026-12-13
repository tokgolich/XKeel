/** 跨组件预填输入框的草稿（例如左栏“＋招聘”预填给总控的话）：按员工 id 存，取一次即清 */
const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

export function setDraft(employeeId: string, text: string): void {
  drafts.set(employeeId, text);
  for (const fn of listeners) fn();
}

export function takeDraft(employeeId: string): string | null {
  const v = drafts.get(employeeId) ?? null;
  drafts.delete(employeeId);
  return v;
}

export function onDraft(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
