# PSComfy Studio (UXP)

面向公开分发的通用 Photoshop UXP 插件，支持**一键选择 ComfyUI 目录**自动识别启动环境与本地工作流，也支持连接任意局域网 / 云端 ComfyUI 服务。

## 核心特性

- **一键目录接入**：在面板或「设置」页选择一次你的 ComfyUI 根目录（兼容官方包、秋叶包、绘世包、源码目录）：
  - **自动识别启动环境**：自动探测 `python/python.exe`、`python_embeded/python.exe`、`venv` 与 `ComfyUI/main.py`，通过内置通用 `manager.py` 无黑框后台拉起（支持 2 分钟空闲卸显存、10 分钟自动停服、关闭 Photoshop 自动回收）；未找到 Python 时自动回退到启动脚本（如 `run_nvidia_gpu.bat`）。
  - **自动扫描并转换工作流**：自动读取 `user/default/workflows/*.json`，**无需手动在 ComfyUI 里导出 API 格式**，直接自动转换为可执行工作流并识别输入/输出槽位。
- **任意远程 ComfyUI 接入**：在「设置」页配置服务地址（默认 `http://127.0.0.1:8188`），支持自定义端口、局域网 IP 或 HTTPS 反代，并支持点击「同步」直接拉取服务端工作流。
- **两层工作流识别与微调**：
  - 优先识别节点标题中的 `PS_IMAGE`、`PS_MASK`、`PS_PROMPT`、`PS_NEGATIVE`、`PS_SEED`、`PS_OUTPAINT`、`PS_OUTPUT`。
  - 未改标题时自动启发式推断（支持 `Reroute`、`PrimitiveNode`、旁路/禁用节点及 `LoadImage` 遮罩槽），并可在「工作流」页手动微调保存。
- **环境体检与跨平台兼容**：连接时自动拉取 `/object_info`，提前提示缺失的自定义节点或模型；自动修复 Windows/macOS 模型路径斜杠差异；返回尺寸与画布不同时自动双线性适配并对齐蒙版。

## 安装方式

1. **Creative Cloud 安装（推荐跨平台分发）**：运行 `npm run release` 生成 `dist/PSComfy-Studio-0.1.0.ccx`，双击通过 Creative Cloud 安装（支持 Windows / macOS）。
2. **Windows 免 Creative Cloud 一键安装包**：运行 `npm run release` 生成 `dist/PSComfy-Studio-0.1.0-win-setup.zip`，解压后双击运行「`安装 PSComfy Studio.bat`」即可自动完成安装与注册（兼容 Windows 自带 PowerShell 5.1，内置一键卸载脚本与简约风 `.ico` 图标）。
3. **开发环境部署**：运行 `npm run build` 后执行 `npm run install:win`。

## 开发与测试

```bash
npm install
npm run build   # 生成图标（含 .ico）与 uxp/main.js
npm test        # 运行工作流转换、识别、校验与像素单元测试
npm run release # 构建并打包 .ccx 与 Windows 一键安装 zip
```

## 开源许可

PSComfy Studio 采用 [GNU Affero 通用公共许可证第 3 版](LICENSE)（AGPL-3.0-only），允许商业使用、修改和再分发。

分发本项目或其修改版时，须遵守 AGPL 第 3 版，保留许可声明，并按协议提供对应源代码。如果你修改了本程序，且修改版支持用户通过网络远程交互，还须向这些用户显著提供免费获取该修改版对应源代码的方式。

第三方依赖、模型及工作流遵循各自的许可条款。
