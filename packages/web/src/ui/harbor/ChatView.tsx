/**
 * Harbor 多员工对话页（T019 / AC-7）：
 * - 无损复用 BotChatPane 全套能力（多专题会话 Tab、粘贴/拖拽最多 6 张图上传、步骤折叠条、模型与 effort、
 *   IDE/MCP 挂载、只读咨询与派发项目校验、消息转任务/存知识/记记忆、IME 防误发送与发送键偏好）；
 * - 右侧提供可开关的员工/上下文信息栏（复用 EmployeeTabs 与快捷跳转完整员工档案 #/profile/:id）。
 */
import '../../styles/harbor-chat-settings.css';

import { defaultBotId } from '../../lib/bots.ts';
import type { Overview } from '../../lib/types.ts';
import { BotChatPane } from '../BotChatPane.tsx';
import { EmployeeTabs } from '../EmployeeInspector.tsx';
import { go, useStoredFlag } from '../hooks.tsx';
import { ToolSetup } from '../ToolSetup.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';

export interface ChatViewProps {
  readonly overview: Overview;
  readonly employeeId: string;
  readonly threadId?: string | null;
}

export function ChatView(props: ChatViewProps) {
  const { overview: o } = props;
  const effectiveEmployeeId = props.employeeId || defaultBotId(o) || '';
  const threadId = props.threadId ?? null;
  const [inspectorOpen, setInspectorOpen] = useStoredFlag('xkeel_harbor_chat_inspector', true);
  // 右侧正在预览文件时先让位，关掉预览后恢复
  const shell = useOptionalHarborShell();
  const previewing = Boolean(shell?.preview);
  const employeeExists = o.employees.some((e) => e.id === effectiveEmployeeId);

  if (o.employees.length === 0) {
    return (
      <div className="hb-chat-view" data-testid="harbor-chat-view">
        <ToolSetup />
      </div>
    );
  }

  return (
    <div className={`hb-chat-view ${inspectorOpen && employeeExists && !previewing ? 'with-aside' : ''}`.trim()} data-testid="harbor-chat-view">
      <div className="hb-chat-main">
        <BotChatPane
          overview={o}
          employeeId={effectiveEmployeeId}
          threadId={threadId}
          inspectorOpen={inspectorOpen && employeeExists && !previewing}
          onToggleInspector={() => {
            setInspectorOpen(previewing || !inspectorOpen);
            shell?.closePreview();
          }}
          sidebarCollapsed={false}
          onExpandSidebar={() => undefined}
          harborMode
          onOpenProfile={() => {
            if (effectiveEmployeeId) go({ view: 'profile', id: effectiveEmployeeId });
          }}
        />
      </div>
      {inspectorOpen && employeeExists && !previewing ? (
        <aside className="hb-chat-aside inspector" aria-label="Bot 上下文信息栏" data-testid="harbor-chat-aside">
          <EmployeeTabs
            key={effectiveEmployeeId}
            employeeId={effectiveEmployeeId}
            threadId={threadId}
            onOpenFullProfile={() => go({ view: 'profile', id: effectiveEmployeeId })}
            onArchived={() => go({ view: 'team' })}
          />
        </aside>
      ) : null}
    </div>
  );
}
