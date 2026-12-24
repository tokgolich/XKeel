/** 测试结果：没运行就说没运行，不和「通过」混在一起 */
export function VerifyResult(props: { verify: unknown }) {
  const v = (props.verify ?? {}) as { passed?: boolean; skipped?: boolean; pending?: boolean; command?: string; output?: string; error?: string };
  const [tone, text] = v.skipped
    ? ['', '未运行测试：项目没有配置测试命令']
    : v.pending
      ? ['warn', '测试还没有重跑']
      : v.passed === true
        ? ['ok', '测试通过']
        : v.passed === false
          ? ['bad', '测试没有通过']
          : ['', '还没有测试结果'];
  const output = v.output || v.error;
  return (
    <div className={`verify-result ${tone}`} data-testid="verify-result">
      <strong>{text}</strong>
      {v.command ? <code>{v.command}</code> : null}
      {output ? <pre className="json">{output}</pre> : null}
    </div>
  );
}
