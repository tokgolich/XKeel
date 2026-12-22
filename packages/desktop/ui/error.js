// 只认固定错误码；文案写死在这里，不显示任何来自外部的文本
const MESSAGES = {
  repo_missing: ['找不到 XKeel 仓库', '桌面壳要用仓库里的 Daemon 与控制台。', '在桌面壳配置目录的 desktop.json（macOS：~/Library/Application Support/dev.xkeel.desktop/；Linux：~/.config/dev.xkeel.desktop/；Windows：%APPDATA%\\dev.xkeel.desktop\\）里把 repoDir 设为仓库根目录。'],
  web_not_built: ['控制台还没构建', '仓库里缺少 packages/web/dist/。', '在仓库根目录运行 npm run build。'],
  node_missing: ['找不到 Node.js', '系统 PATH 和常见安装目录里都没有找到 node。', '请从 nodejs.org 或系统包管理器安装 Node.js 26 或更高版本。'],
  node_too_old: ['Node.js 版本太低', 'XKeel 需要 Node.js 26 或更高版本（原生运行 TypeScript）。', '请升级至 Node.js 26 或更高版本（nodejs.org 或系统包管理器）。'],
  port_in_use: ['端口已被占用', '可能终端里的 npm run daemon 还在运行，或其他程序占用了这个端口。', '先关掉它；或在 desktop.json 里换一个 port。'],
  config_invalid: ['公司配置无效', 'Daemon 读不懂 .xkeel/ 下的配置。', '在「查看日志」里找具体提示，改好配置文件。'],
  settings_invalid: ['桌面壳设置文件格式错误', 'desktop.json 不是合法的 JSON。', '修正或删除桌面壳配置目录中的 desktop.json（macOS：~/Library/Application Support/dev.xkeel.desktop/；Linux：~/.config/dev.xkeel.desktop/；Windows：%APPDATA%\\dev.xkeel.desktop\\）。'],
  ready_timeout: ['Daemon 启动超时', '30 秒内没有就绪。', '在「查看日志」里看卡在哪一步。'],
  protocol_mismatch: ['桌面壳与 Daemon 版本不一致', 'Daemon 的宿主协议版本或端口与桌面壳不符。', '把仓库与桌面壳更新到同一版本后重新构建。'],
  daemon_crashed: ['Daemon 反复意外退出', '10 分钟内已自动重启 2 次，为避免崩溃循环不再自动重启。', '在「查看日志」里找原因。'],
  bundle_incomplete: ['安装包不完整', 'XKeel 安装包内缺少自带的 Node、Daemon、沙箱组件或控制台文件。', '重新下载安装对应平台的 XKeel 安装包；具体缺了哪个文件见「查看日志」。'],
  spawn_failed: ['无法启动 Daemon 进程', '创建子进程或日志文件失败。', '在「查看日志」里找原因，或检查磁盘空间与权限。'],
};
const code = new URLSearchParams(location.search).get('code') ?? '';
const m = Object.prototype.hasOwnProperty.call(MESSAGES, code) ? MESSAGES[code] : ['XKeel 没能启动', '发生了未知错误。', '在「查看日志」里找原因。'];
document.getElementById('title').textContent = m[0];
document.getElementById('detail').textContent = m[1];
document.getElementById('fix').textContent = m[2];
