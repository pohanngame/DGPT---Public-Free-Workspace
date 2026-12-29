# common-free

`common-free` 用于从教务课表中整理多位教师的公共空闲时段，支持排会、排课等场景。应用以 Node.js 22 运行，使用 `node:sqlite` 保存本地数据，不依赖 ORM。

## 项目简介

系统从 CAS 和教务系统获取教师课表，按学期、周次和教师集合计算 7 天 × 6 节的公共空闲结果。同步过程按学院拉取课表，并用全校总表补充只在总表中出现的教师；这类教师标记为 `UNAFFILIATED`（未分院系）。

## 核心特性

- 按姓名或 `pinyin_initials` 检索教师，并可按学院、专业筛选。
- 支持保存教师分组；数据表名为 `preset_groups` 和 `preset_group_members`。
- 导入 `.csv`、`.txt`、`.tsv` 或直接粘贴的逗号/Tab 分隔文本。也可以粘贴从 Excel 复制出的制表符文本；不解析 `.xlsx` 二进制文件。
- 以 7 天 × 6 节，即 42 个格子，展示公共空闲；冲突等级为 `FREE`、`ONE_BUSY`、`MANY_BUSY`。
- 同步支持登录、滑块挑战和进度查询。滑块界面固定为 300×150 的轨道，提交的 `canvasWidth` 是轨道的 `clientWidth`，`move` 是拖动距离。
- 登录密码使用页面提供的 salt 做 AES。密码不写入数据库；同步任务只保存在进程内。
- Cookie 仅在教师页确实含有 `xnxqh` 且标题不是登录页时写入 `.jw_cookie_cache.json`，目标权限为 `0600`。该缓存不入库、不进 Git。
- 轻量来自较少的生产依赖和原生 SQLite，而不是未经必要的抽象或 ORM。

## 技术栈与架构

- 运行时：Node.js 22（`node:sqlite`）
- 服务端：TypeScript、Fastify
- 前端：Vue 3、Vite
- 数据：SQLite 文件 `data/app.sqlite`
- 生产依赖：`fastify`、`jpeg-js`、`vue`、`playwright-core`

```mermaid
flowchart LR
  B[浏览器] --> S[同一端口的 Fastify]
  S --> D[(SQLite\ndata/app.sqlite)]
  S -.同步时.-> C[CAS\nauthserver]
  S -.同步时.-> J[教务\njw.dgpt.edu.cn]
  S --> A[dist/ 静态资源]
```

生产使用一个端口：`npm start` 同时提供 `dist/` 和 `/api`，且 `/api/*` 不交给静态文件处理。默认 `PORT=3000`、`HOST=127.0.0.1`；Docker 中绑定 `0.0.0.0`。

## 快速开始

### 本地开发

```bash
npm install
# 可选：只有在需要覆盖教务地址时才复制，账号密码不写入任何文件
cp .env.local.example .env.local
npm run dev
# 另开终端启动 API 服务
npm start
```

Vite 开发服务器默认使用 5173，并将 `/api` 代理到 3000。

### 构建与生产运行

```bash
npm run build
npm start
```

### 学校要求手机验证时

在安装了 Edge 或 Chrome 的 Windows 电脑上，用上面的生产运行命令启动本机服务，打开 `http://127.0.0.1:3000`（如改过端口，使用实际端口）。

1. 点击“同步课表”，选好学期，点击“浏览器登录同步”。
2. 在新窗口的学校官网完成登录和手机验证。仅在自己的电脑上选择信任浏览器。
3. 保持新窗口打开，直到工作台显示同步结果。关闭窗口会中断正在进行的验证或读取。

浏览器使用独立的用户目录，学校的登录状态和信任记录可能会保留在本机。工作台不读取日常浏览器的登录状态。Docker 和远程访问不提供这个本机登录入口。

使用学校默认地址时，也可以在下方输入账号和密码，点击“账号登录同步”。本机服务会打开同一专用浏览器，在学校官网重新提交本次账号和密码。学校可能仍会要求滑块或手机验证，请在新窗口完成。工作台提交后会清空密码框，重试时需重新输入。若学校自动复用旧会话、无法打开新的账号登录表单，请使用“浏览器登录同步”并确认登录身份。

### Docker

Dockerfile 使用 `node:22-slim` 两阶段构建。Compose 默认只把容器端口 `3000` 映射到宿主机回环地址 `127.0.0.1:8089`，仅挂载 `./data:/app/data`，设置 `restart: unless-stopped`、`mem_limit: 512m`、健康检查与日志轮转。该内存值是容器上限，不代表实测常驻内存。

映射地址由环境变量控制，默认值写在 compose 内，所以**需要公网访问时不用改 compose**：在项目目录建 `.env` 写 `APP_HOST=0.0.0.0`（端口也可用 `APP_PORT` 覆盖），`git pull` 就不会产生冲突。只在内网使用时，保持默认并走 SSH 隧道：`ssh -L 8089:127.0.0.1:8089 <user>@<server>`。

```bash
docker compose build
docker compose up -d
docker compose ps
```

## 目录结构

```text
.
├── server/src/       # Fastify API、同步、解析器、SQLite 数据访问
├── server/test/      # node:test 测试
├── web/              # Vue 3 前端
├── docs/             # PRD 与工程总结
├── data/             # 运行时 SQLite 数据（不入 Git）
├── Dockerfile
├── docker-compose.yml
└── vite.config.ts
```

`.gitignore` 已忽略 `.env.local`、`.jw_cookie_cache.json`、`data/`、`xu-shu-xitong/`、`probe/` 和 `dist/`。

## API 概览

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/semesters` | 学期列表 |
| GET | `/api/colleges` | 学院列表 |
| GET | `/api/teachers` | 检索与分页查询教师 |
| GET / POST | `/api/presets` | 查询或创建教师分组 |
| DELETE | `/api/presets/:name` | 删除教师分组 |
| GET / PUT | `/api/settings` | 查询或更新设置 |
| POST | `/api/programs/import` | 导入专业文本 |
| POST | `/api/common-free` | 查询教师公共空闲 |
| POST | `/api/sync/start` | 使用教务账号和密码启动同步 |
| GET | `/api/sync/browser-available` | 查询本机浏览器登录是否可用 |
| POST | `/api/sync/browser` | 提交 `semesterCode`，在本机浏览器登录并同步 |
| POST | `/api/sync/slider` | 提交滑块轨迹 |
| GET | `/api/sync/:jobId` | 查询同步进度 |

`/api/sync/start` 必须同时携带教务账号与密码，缺少任意一项返回 422。密码不入库，服务端不会从环境变量读取凭据。本机专用浏览器可用且使用学校默认地址时，该接口通过专用浏览器提交登录表单。其他部署保留原有服务端登录流程。`/api/sync/browser` 只提交学期，账号、密码和短信验证码均在学校官网输入。两种方式共用同步进度接口。
