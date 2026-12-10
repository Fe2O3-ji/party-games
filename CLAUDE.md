# 项目开发说明

- 先阅读[架构与目录](docs/architecture.md)和[开发与发布指南](CONTRIBUTING.md)。游戏规则见 [docs/gameplay.md](docs/gameplay.md)。
- 项目使用 Node.js 内置模块。提交前运行 `npm run check` 和 `npm test`。界面改动用独立浏览器会话手动验证。
- 新增游戏阶段时，同步检查房间状态、`viewFor()`、计时器清理、多人视图和前端 `renderKey()`。
- 界面样式优先复用 `public/style.css` 已有的表单、面板和按钮组件。
- 使用临时 `STATS_FILE` 测试统计，切勿提交实际昵称或统计文件。
