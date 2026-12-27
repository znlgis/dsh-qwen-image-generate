# 千问生图与视频（@dsh-gis/dsh-qwen-image-generate）

给 DSH 增加三个工具：用千问 Token Plan 的模型按文字描述生成图片或视频，产物下载到当前会话的工作目录。

要求 DSH **0.4.0-rc.1 及以上、0.5.0 以下**（`package.json` 的 `engines.dsh` 为 `^0.4.0-rc.1`）。
0.3.x 请继续用 1.7.0，更早的 DSH 请用 1.6.0——从 0.4 起，宿主会按 `engines.dsh` 跳过不兼容的插件，
旧版本号会被直接拒绝加载。0.4.0-rc.1 仍按工具定义上声明的 `timeoutMs` 装配协作式截止时间，
本插件三个工具都声明了覆盖自身最长调用的截止时间；在 0.4.0-rc.1 下的注册、schema 与截止时间均
已用真实宿主验证。

- `qwen_image_generate`：同步调用图像生成接口，图片直接显示在对话里。
- `qwen_video_generate`：提交异步视频任务并轮询，成片下载为 MP4（渲染通常要一到几分钟）。
- `qwen_image_list`：读取输出目录 `.manifest.jsonl` 里最近的条目，复盘之前画过什么、用什么参数。

## 用法

在对话里直接说「用千问画一张……」「生成一段……的视频」，模型会调用对应工具。也可以显式指定参数。

### 图片

- 模型：`wan2.7-image-pro`（默认）、`wan2.7-image`、`qwen-image-3.0-pro`、`qwen-image-2.0-pro`、`qwen-image-2.0`
- 尺寸：`宽*高`，例如 `1024*1024`（默认）、`1536*1024`、`720*1280`
- 一次最多 6 张：`count` 重画同一提示词，`prompts` 一次画一组不同主体（1~6 条，每条一张图，`count` 对每条生效，
  `prompts.length × count` 不能超过 6）。系列图用 `prompts` 一次出完，不要用多次调用拼
- `name_prefix` 指定文件名：字符串给所有文件加前缀（`cat` → `cat_01.png`），数组按顺序逐个命名且数量必须与图片数一致；
  默认仍是 `qwen_<时间戳>_<序号>.png`
- 服务不支持批量字段（`n`）时自动退回逐张请求，并保留已成功的图片：失败的那张写进 `warnings`，整批不会因为一张失败被丢弃
- `negative_prompt` 只在 `qwen-image-3.0` 系列上原样发送（最长 500 字符，超出截断并告警）；其他模型会把它以
  `Avoid: <negative_prompt>` 的形式追加到 prompt 末尾并给出 `warnings`，需要精确约束时优先换用 3.0 系列
- 每次调用会把提示词、模型、尺寸、seed 等写成一行追加到输出目录的 `.manifest.jsonl`，返回的 `manifestPath` 指向它；
  视频成片同样记录（`kind: "video"`），重复出图/复现时先看这里，或用 `qwen_image_list` 直接列出最近条目

#### 参考资料图

- 传入 `image_urls` 可让支持图生图的模型改图（公开链接或 data URL，1~3 个）。公开链接由服务端下载，长度不受本地限制；
  但其中 **data URL** 是随请求体一起发送的，同样受 `maxInputDataUrlChars` 约束，超限在本地报 `QWEN_IMAGE_INPUT_TOO_LARGE`
- 本地图片用 `image_paths` 直传（1~3 个，路径必须在会话工作区内）：插件读取文件、识别 PNG/JPEG/WebP/GIF，转成 data URL 发给服务，
  不用手工 base64
- 参考图**宽高都得 ≥ 240px**（服务端下限，实测 1×1 会被 400 拒）：两种传法都在本地先检查，不满足直接报 `QWEN_IMAGE_BAD_INPUT`，不浪费计费请求
- `image_paths` 与 `image_urls` 互斥，同时传会报 `INVALID_ARGS`；参考图不是受支持的图片格式同样报 `INVALID_ARGS`
- 用 `image_paths` 传参考图、又未显式传 `size` 时，按参考图宽高比从内置预设档位中选最接近的（如 16:9 → `1280*720`），并在 `warnings` 说明推导结果，
  避免默认的 `1024*1024` 把横图压成方图；形状差距过大（约 4% 以上）时保留配置的默认尺寸。`image_urls` 只按链接原样转发，读不到宽高，不会推导
- `edit_region`（`{ x, y, width, height }`，取值 0~1 的分数坐标）把「只改这一块」的意图转成服务端的编辑区域提示，
  仅在有参考图时可用；超出参考图范围会在本地报 `INVALID_ARGS`。注意编辑接口是整图重生成，不是像素级修补
- `timeout_ms`（5000~600000）覆盖本次生图调用的总预算，含生成与下载；不传则用配置里的 `timeoutMs`
  工具会在宿主侧声明一个覆盖整个取值范围的截止时间，因此给足预算不会被提前打断

### 视频

- 模型：`wan3.0-video`（默认，支持文生视频、首帧/首尾帧、全能参考、有声视频）、`wan3.0-video-prime`；
  也可用 `happyhorse-1.1-t2v`、`happyhorse-1.1-i2v`、`happyhorse-1.1-r2v`
- `resolution`：`480P`、`720P`（默认）、`1080P`
- `ratio`：`16:9`（默认）、`9:16`、`1:1`、`4:3`、`3:4`、`21:9`、`adaptive` 等；
  传首帧/尾帧且没显式指定比例时自动用 `adaptive`，保住原图构图
- `duration`：秒数，`-1` 交给模型决定，或 2~30（默认 5）
- `media`：输入素材数组，每项 `{ "type": "...", "url": "..." }`，类型见下：
  `first_frame`、`last_frame`、`reference_image`、`reference_video`、`reference_audio`、`file`、`link`。
  `first_frame`/`last_frame` 与参考类素材互斥；`file`/`link` 可与参考类组合。素材顺序决定提示词里「图1」「视频1」的指代。
  传 `file`/`link` 时服务要求开启提示词改写，插件会自动带上 `prompt_extend: true`。
- 其余可选参数：`audio`（是否带音轨）、`watermark`、`seed`、`prompt_extend`
- 结果里的 `warnings` 会说明被忽略的参数（例如用 `task_id` 续查时又传了 prompt），以及渲染完成但下载仍需续取的情况

视频是异步任务：这次调用最多等 `wait_seconds`（默认 90 秒），还没渲染完就返回 `status: "pending"` 和
`task_id`；再用 `task_id` 调一次即可继续等待并下载。任务 id 的有效期是 24 小时。

默认 90 秒只是让通常情况能快点拿到答复，不是硬上限：需要的单次等待更长就显式传 `wait_seconds`（上限 1800），
工具声明的宿主截止时间覆盖到这个上限——提交、整段等待与下载都算在里面——所以长等待不会被宿主截断。
超过配置默认值（`videoWaitMs`）时结果会附 `warnings`，说明这次调用会一直占着这一轮。
轮询途中被取消、或服务连续返回不出任务状态时，
都会返回 `pending` 而不是抛错，已提交的任务记在输出目录的 `.pending-tasks.json`，进程崩溃后照着里面的
`taskId` 继续查即可。成片已渲染完但下载被中断时同样返回
`pending` 并保留 `taskId`，再调一次只下载文件，不会重新渲染、也不重复计费。
续查时请传与提交时相同的 `output_dir`：待办账本 `.pending-tasks.json` 就放在那个目录里。

### 查看出图记录

`qwen_image_list` 读输出目录的 `.manifest.jsonl`，返回其中最近的条目（新条目排在后面）：

- 入参：`output_dir`（可选，默认会话目录下的 `qwen-images/`）、`limit`（可选，1~50，默认 10）
- 返回：`directory`、`total`，以及 `entries[]`；每条含 `kind`（`image`/`video`）和 `file`，账本记了的话还带上 `prompt`、
  `model`、`createdAt`、`width`/`height` 与 `bytes`；账本里有记录时另有 `manifestPath`
- 账本不存在时返回空 `entries` 与 `total: 0`，不报错；个别行解析失败会被跳过，不影响其余条目

生成的文件保存在会话目录下的 `qwen-images/` 与 `qwen-videos/`，命名形如
`qwen_20261125_140901_1.png`、`video_20261125_140901_1.mp4`。
可用 `output_dir` 参数改到别的目录（相对路径按会话目录解析，且必须留在会话工作区内）。

## 配置 API Key

插件不保存密钥本身，只保存**凭据名**。默认读取 `DASHSCOPE_API_KEY`（与本仓库 `cordis.patch.yml` 的取值一致）：

1. 到千问 Token Plan 控制台获取以 `sk-sp-` 开头的 API Key（[接入概览](https://platform.qianwenai.com/docs/token-plan)）。
2. 在 DSH 的模型与凭据设置里保存为 `DASHSCOPE_API_KEY`；或在启动 DSH 前 `export DASHSCOPE_API_KEY=sk-sp-...`。

凭据解析顺序由 DSH 凭据服务决定：存储的凭据 > 启动环境变量 > 项目 `.env` > harness home 的 `.env`。

## 可配置项

编辑插件行（**插件** → 该插件 → 配置）即可修改，对应 `cordis.patch.yml` 中该行的 `config`：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `apiKeyEnv` | `DASHSCOPE_API_KEY`（`cordis.patch.yml` 中的取值） | 凭据名，不是密钥值 |
| `baseUrl` | `.../services/aigc/multimodal-generation/generation` | 图像生成接口 |
| `defaultModel` | `wan2.7-image-pro` | 生图未指定模型时使用 |
| `defaultSize` | `1024*1024` | 生图未指定尺寸时使用 |
| `timeoutMs` | `110000` | 单次生图调用的默认总预算（预留约 15 秒给下载已完成的图片）；工具的宿主截止时间由它和 `timeout_ms` 上限一起推导，所以调高它不会让调用被提前打断 |
| `videoBaseUrl` | `.../services/aigc/video-generation/video-synthesis` | 视频提交接口；任务查询地址由它派生 |
| `defaultVideoModel` | `wan3.0-video` | 视频未指定模型时使用 |
| `defaultVideoResolution` | `720P` | 视频未指定分辨率时使用 |
| `defaultVideoRatio` | `16:9` | 视频未指定比例时使用 |
| `defaultVideoDuration` | `5` | 视频未指定时长（秒）时使用 |
| `videoTimeoutMs` | `180000` | 单次提交/查询请求的预算；成片下载另行封顶 60 秒，失败可凭 task_id 续取 |
| `videoPollIntervalMs` | `5000` | 轮询间隔 |
| `videoWaitMs` | `90000` | 单次工具调用默认等待时长，等不到就返回 task_id；只是默认值，`wait_seconds` 可以更长，工具的宿主截止时间覆盖到上限 |
| `outputDir` | 空（用会话目录） | 会话目录不可用时的兜底目录 |
| `maxImageBytes` | `67108864` | 单张图片下载上限（64 MiB），超限即中断并提示调高 |
| `maxVideoBytes` | `536870912` | 单个视频下载上限（512 MiB），超限即中断并提示调高 |
| `maxInputBytes` | `8388608` | 单张参考图的原始字节上限（8 MiB）；`image_paths` 读到的文件超过即报 `QWEN_IMAGE_INPUT_TOO_LARGE` |
| `maxInputDataUrlChars` | `100000` | 单张参考图编码成 data URL 后的字符上限（实测约 10 万字符，再大会被服务端 400 拒绝） |
| `asciiStems` | `false` | 是否把文件名前缀里的非 ASCII 字符改成 `_`，便于下游工具（如 OpenCV 的 Windows 构建）打开文件 |
| `allowedSizes` | `[]`（空=不校验） | 允许的尺寸白名单；非空时请求的 `size` 不在列表内即在本地报 `INVALID_ARGS` |

## 说明与限制

- 生成会把提示词（以及图生图/参考生视频时的输入素材）发送到千问 Token Plan 接口，按套餐用量计费；视频消耗高于图片。
- `output_dir` 只能指向会话工作区内，越界路径会被拒绝；判断时会解析已有的符号链接/junction，工作区里指向外部的链接也绕不过去。配置项 `outputDir` 是运维配置，不受这条限制。`image_paths` 里的路径同样必须在会话工作区内。
- 单次生图调用默认预算 `timeoutMs` 为 110 秒。生图是同步接口，没有 task id 可续查，所以预算本身就是保护：
  预算里预留约 15 秒给下载，生成阶段超时后仍会保存已经生成并计费的图片，一张都没生成时才返回 `QWEN_IMAGE_TIMEOUT`
  并提示拆分调用。批量时按单张十几到几十秒估算，宁可分两次调用。
  单次调用也可以用 `timeout_ms` 临时覆盖，上限 600000（10 分钟）；工具的宿主截止时间按这个上限加下载与收尾余量推导，
  因此给足预算不会在宿主侧被提前打断，代价是这一轮要等那么久。
- 参考图走 `image_paths` 时，插件先在本地把文件编码成 data URL 再发请求；直接把 data URL 塞进 `image_urls` 也一样随请求体发送。
  实测 data URL 到约 10 万字符还能被服务端接受，再大就会被 400 拒绝（表现为“参考图数据无效”或下载 data URL 失败）；
  因此 `maxInputDataUrlChars` 默认 100000，两种传法超过时都在本地直接报 `QWEN_IMAGE_INPUT_TOO_LARGE`，不浪费一次计费往返。
  图片偏大时先缩小或重编码；`image_urls` 里的公开链接不受此限，因为那是服务端去下载的。
- 编辑接口是整图重生成，不是像素级修补：即使传了 `edit_region`，服务端也只把它当区域提示，返回的是重新绘制过的整张图，
  未指定的细节也可能被重绘。去水印、局部改动这类要求请预期画面细节会有变化，不要把它当成 Photoshop 式的局部合成。
- 只有服务明确拒绝批量字段 `n` 时才会退回逐张请求；尺寸、种子等其他 400 不会被按图片数重复请求，避免为一个不可能成功的请求重复计费。
- 生图返回 401/403 时报 `QWEN_IMAGE_FORBIDDEN`，说明凭据缺失/过期，或当前套餐对所选模型没有权限，错误信息里会列出可用模型；
  400 里能归因为参考图或输入本身问题的报 `QWEN_IMAGE_BAD_INPUT`。按错误信息调整模型或参考资料后重试，不要原样重提。
- 已提交但没等到结果的视频任务记在输出目录的 `.pending-tasks.json`，任务完成或明确失败后自动移除；
  账本按输出目录串行更新，并且先写临时文件再改名覆盖，进程中途被杀不会留下半截账本；解析失败的账本会改名成
  `.pending-tasks.json.corrupt-<时间戳>` 保留现场，而不是被下一次写入静默清空。
- 视频提交若超时，插件无法确认任务是否已创建，会返回 `QWEN_VIDEO_SUBMIT_UNKNOWN` 并提示先看 Token Plan 控制台；
  直接重提会重复计费。
- 图片/视频下载都有字节上限（`maxImageBytes` / `maxVideoBytes`），流式读取超限即中断，异常响应不会撑爆内存。
- 接口返回的图片/视频链接有时效，插件会立即下载到本地，因此不依赖该链接。
- 图片只有在当前模型声明支持图片输入时才作为图片块进入对话；纯文本模型只会收到文件路径。视频只返回本地路径。
- 账本的并发保护只在单个 DSH 进程内生效：多个进程同时往同一输出目录提交视频时，仍可能互相覆盖（改名替换保证不会留下半截文件）。
  共享同一工作目录的多实例场景请避免同时提交视频，或给每个实例配不同的 `output_dir`。
- DSH 0.4 引入执行主机（execution host）后，本插件仍在运行 DSH 的这台主机上读写本地会话工作目录，没有声明 `host`。
  绑定到非本地执行主机的会话调用这三个工具时，宿主会以 `HOST_UNSUPPORTED` 拒绝；本地会话不受影响。
- 关闭插件后工具立即消失，已下载的文件保留在工作目录中。

## 错误码

| 码 | 含义 | 处理 |
|---|---|---|
| `INVALID_ARGS` | 参数不合法：`image_paths` 与 `image_urls` 同时传、参考图格式不支持/`edit_region` 越界、`size` 不在 `allowedSizes`、`timeout_ms` 超范围等 | 按错误信息改参数；这类错误在发请求前就抛出，不消耗额度 |
| `QWEN_IMAGE_NO_API_KEY` | 找不到配置的凭据名 | 按「配置 API Key」一节保存 `DASHSCOPE_API_KEY`，或改用配置里的 `apiKeyEnv` |
| `QWEN_IMAGE_REQUEST_FAILED` | 服务拒绝请求（非 400/403 的 HTTP 错误） | 先看错误里的服务端原文；429/5xx 已自动重试，仍失败可稍后再试 |
| `QWEN_IMAGE_FORBIDDEN` | 401/403：凭据缺失或过期，或当前套餐不含所选模型 | 先确认凭据有效；模型无权限时换错误信息里列出的可用模型，或去控制台确认套餐权限 |
| `QWEN_IMAGE_BAD_INPUT` | 参考图宽高小于 240px（服务端下限），或 400 中可归因为参考图/输入本身的问题 | 换用宽高均 ≥ 240px 的参考图；其余按错误信息调整后重试，不要原样重提 |
| `QWEN_IMAGE_INPUT_TOO_LARGE` | 参考图超过 `maxInputBytes`，或 `image_paths`/`image_urls` 里的 data URL 超过 `maxInputDataUrlChars` | 先缩小/重编码图片，或改传公开链接用 `image_urls`；确有必要再调高对应配置 |
| `QWEN_IMAGE_TIMEOUT` | 本次预算内一张图都没生成 | 拆成更少的提示词/张数分次调用，或调高 `timeout_ms`、`timeoutMs` 与宿主工具超时 |
| `QWEN_IMAGE_DOWNLOAD_FAILED` | 图已生成但下载失败 | 错误信息带首个源 URL；部分失败时 `warnings` 也会带 URL，可人工补下 |
| `QWEN_IMAGE_DOWNLOAD_TOO_LARGE` | 下载内容超过 `maxImageBytes` | 确认返回的是图片而非异常响应；确需更大文件再调高配置 |
| `QWEN_IMAGE_NO_IMAGE` | 服务返回成功但没有图片 | 换提示词或模型重试 |
| `QWEN_IMAGE_BAD_RESPONSE` / `QWEN_IMAGE_NETWORK` / `QWEN_IMAGE_NAME_CONFLICT` | 响应非 JSON、网络失败、找不到可用文件名 | 重试或换 `name_prefix`/`output_dir` |
| `QWEN_VIDEO_*` | 视频侧错误（`QWEN_VIDEO_SUBMIT_UNKNOWN`、`QWEN_VIDEO_TASK_FAILED`、`QWEN_VIDEO_DOWNLOAD_FAILED`、`QWEN_VIDEO_BAD_CONFIG` 等） | 见错误信息；提交类不确定时先查 Token Plan 控制台，避免重复计费 |

## 开发与测试

```bash
npm test          # 离线测试（node --test）：桩掉 fetch 与 ctx 服务，不联网、不消耗额度
npm run check     # 语法门禁：入口、src/ 与 test/ 逐个 node --check
npm run coverage  # 覆盖率门禁：行覆盖低于 90% 即失败
npm run e2e -- --dry-run   # 真实端点：仅校验 key 与两份请求体，不发请求
```

测试覆盖参数校验、批量回退、重试预算、输出目录越界、并发命名、pending 任务账本、超时与下载中断、
宿主截止时间等路径；
CI 在 Node 20/22/24 上跑同一套测试，并用 `npm pack --dry-run` 校验发布内容。

测试分成四组，都在 `test/` 下，由 `node --test` 发现：

| 文件 | 覆盖什么 |
|---|---|
| `test/offline.test.mjs` | 54 个端到端场景：桩掉 fetch 与 ctx，跑完整工具调用 |
| `test/media.test.mjs` | 容器嗅探、像素尺寸、data URL、文件名、尺寸推导的逐分支单测 |
| `test/workspace.test.mjs` | 会话目录、越界（含符号链接）、唯一命名、manifest、路由判定 |
| `test/properties.test.mjs` | 20 条属性测试：确定性生成器，不变量对每个样本成立 |
| `test/deadline.test.mjs` | 宿主截止时间契约：每个工具都声明了正整数 `timeoutMs`，且高于其参数允许的最长调用 |
| `test/manifest.test.mjs` | 包清单契约：版本、`engines.dsh`、bundle patch、导出入口、图标与双语 locale 元数据 |
| `test/media.test.mjs` / `workspace.test.mjs` / `http.test.mjs` / `retry.test.mjs` / `util.test.mjs` / `ledger.test.mjs` / `list.test.mjs` / `video-args.test.mjs` | 模块级单测：把每个分支直接钉住，包括错误码、边界与下限 |

其中一组测试专门锁住"本地能判定的错误绝不发出付费请求"：38 个参数与路径守卫逐个断言
返回的错误码**并且** fetch 调用次数没有增加——守卫失效时这条断言会先失败，而不是由账单发现。
`npm run coverage` 把行覆盖、分支覆盖、**以及每个文件的分支覆盖**都钉在 90%；
目前实测行 99.6%、分支 96.0%、函数 98.0%，全部 14 个模块逐个过线，共 254 个测试。
`_e2e.mjs` 需要真实 key 与额度，因此只挂在手动触发的 workflow 上（`workflow_dispatch`），
不在 push 构建里跑。

## 代码结构

```text
index.js              入口：插件名、注入的服务、apply() 装配三个工具
src/config.js         默认值、上限与解析后的配置（cordis.patch.yml 按名字覆盖）
src/errors.js         QwenImageError / ImageArgsError 两种失败形态
src/http.js           鉴权请求、限长读取、下载、状态码到错误码的映射
src/media.js          容器嗅探、像素尺寸、文件名格式化
src/workspace.js      会话目录、越界防护、唯一文件名、JSONL manifest
src/ledger.js         已计费未完成任务的账本
src/retry.js          付费步骤的重试策略表
src/image-args.js     图片工具的参数校验与参考图本地拦截
src/video-args.js     视频工具的参数校验与任务状态读取
src/tools/image.js    qwen_image_generate
src/tools/list.js     qwen_image_list
src/tools/video.js    qwen_video_generate
scripts/check.mjs     语法门禁（npm run check，跨平台逐个 node --check）
```

改动落在一个文件里，而不是在 2400 行的入口里翻找。

## 接口参考

- [接入图像生成模型](https://platform.qianwenai.com/docs/token-plan/best-practices/image-generation)
- [接入视频生成模型](https://platform.qianwenai.com/docs/token-plan/best-practices/video-generation)
- [wan3.0-video 视频生成 API](https://platform.qianwenai.com/docs/api-reference/video-generation)
- [Qwen 图像生成与编辑 API](https://platform.qianwenai.com/docs/api-reference/image-generation/qwen-image-editing)
