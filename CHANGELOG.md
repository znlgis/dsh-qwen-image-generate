# 更新日志

## 1.6.0

无障碍重构与测试体系建立，对外行为零变化。

- 拆分：`index.js` 从 2416 行降到 50 行，实现按职责拆进 `src/`（config / errors / http /
  media / workspace / ledger / retry / util / image-args / video-args / tools/*）。
- 重构：三套重试实现收敛成一张策略表（`src/retry.js`）；账本写入收敛成
  `updatePendingTasks`；扩展名查表；两处空 `catch` 回调改为 `try` 块。
- 测试：`_offline-test.mjs`（自研 runner）迁移到 `node --test`，并新增模块级单测与
  属性测试，共 244 个测试、13 个测试文件。
- 测试锁死"本地能判定的错误绝不发出付费请求"：38 个守卫逐个断言错误码**并且**
  fetch 调用次数没有增加。
- 覆盖率门禁：整体行/分支/函数，以及**每个文件**的分支与函数，都钉在 90%。
  实测行 99.5%、分支 96.0%、函数 97.9%。
- CI：`_e2e.mjs` 接入 `workflow_dispatch`（真 key 才真跑），并修正 step 级 env 在
  `if` 求值中不可见导致永远跳过的问题。


## 1.5.0

- 新增参数 `image_paths`：直接传会话工作区内的本地图片（1~3 个，PNG/JPEG/WebP/GIF），由插件读取并转成 data URL 发送，不必再手工 base64；与 `image_urls` 互斥。
- 新增参数 `timeout_ms`（5000~600000）：单次生图调用的总预算，覆盖生成与下载两段，不传时沿用配置的 `timeoutMs`。
- 新增参数 `edit_region`：用 0~1 的分数坐标圈出要改的区域，作为服务端的编辑区域提示；没有参考图时在本地报 `INVALID_ARGS`。
- 参考图存在且未显式传 `size` 时，按参考图宽高比从内置预设档位中选最接近的（如 16:9 → `1280*720`），并在 `warnings` 说明推导结果，不再一律套用 `1024*1024`。
- `negative_prompt` 在非 `qwen-image-3.x` 模型上不再是“静默丢弃”：以 `Avoid: <negative_prompt>` 追加到 prompt 末尾发送，并在 `warnings` 里说明。
- 新增错误码：`QWEN_IMAGE_FORBIDDEN`（401/403，凭据缺失或套餐对所选模型无权限，错误信息列出可用模型）、`QWEN_IMAGE_INPUT_TOO_LARGE`（参考图超过字节或 data URL 字符上限，本地拦截，不浪费计费请求）、`QWEN_IMAGE_BAD_INPUT`（400 中可归因为参考图/输入本身问题的）。
- 新增配置项 `maxInputBytes`（默认 8 MiB）、`maxInputDataUrlChars`（默认 100000）、`asciiStems`（默认 false）、`allowedSizes`（默认空=不校验）。
- 新增工具 `qwen_image_list`：读取输出目录的 `.manifest.jsonl`，返回最近条目（新条目排在后面；`kind`/`file`/`prompt`/`model`/`createdAt`/尺寸/字节数），账本不存在时返回空列表。
- `image_urls` 里的 data URL 也做同样的字符数预检：超过 `maxInputDataUrlChars` 时本地报 `QWEN_IMAGE_INPUT_TOO_LARGE`，不再等到服务端以“参考图数据无效”之类的 400 拒绝；公开链接不受此限，仍原样转发。
- 新增参考图最小尺寸预检：宽高小于服务端下限 240px 时本地报 `QWEN_IMAGE_BAD_INPUT`（实测 1×1 被 400 拒），`image_paths` 与 `image_urls` 的 data URL 都覆盖；data URL 只解码前缀读尺寸头，不整段解码。
- 实测约束补进文档：参考图 data URL 约 10 万字符是被服务端接受的量级，再大会以 400 拒绝；参考图下限 240×240；编辑接口是整图重生成而非像素级修补。

## 1.4.0

- 生图预算拆成生成与下载两段：生成阶段超时后仍会保存已完成并计费的图片；一张都没生成时返回 `QWEN_IMAGE_TIMEOUT`。
- 只有在服务明确拒绝批量字段 `n` 时才退回逐张请求；其他 400 不再按图片数重复请求，避免重复计费。
- `negative_prompt` 超过 500 字符时截断，并在 `warnings` 里说明。
- 图片/视频下载加上限（`maxImageBytes` 默认 64 MiB、`maxVideoBytes` 默认 512 MiB），流式读取超限即中断。
- 视频下载失败会重试；下载被取消或超时时返回 `pending` 并保留 taskId，重调只下载文件，不重新渲染。
- 视频任务账本按输出目录串行更新，并发提交不再互相覆盖；账本记录完整提示词与提交参数。
- 用 `task_id` 续查时沿用账本里记录的模型，prompt/素材被忽略时写进 `warnings`。
- 视频成片同样写入输出目录的 `.manifest.jsonl`（用 `kind` 区分图片与视频）。
- `videoBaseUrl` 在提交前校验，配置错误不会再产生已计费却查不到的任务。
- 文件名前缀拒绝 Windows 保留设备名（CON、NUL 等）。
- 连续拿不到任务状态时保留 taskId 并返回 `pending`，不再删除账本条目（任务可能仍在渲染并计费）。
- 账本改为“写临时文件再改名”的原子替换；损坏的账本改名保留，不再被下一次写入静默清空。
- `output_dir` 越界检查会解析符号链接/junction；非字符串的 `output_dir` 直接报 `INVALID_ARGS`。
- 视频提交/查询的超时不再被当成网络错误重试；提交超时返回 `QWEN_VIDEO_SUBMIT_UNKNOWN`，提交预算封顶 60 秒。
- `wait_seconds` 超过宿主默认 120 秒时给出 `warnings` 提醒，并说明被宿主杀掉后如何用 task_id 续查。
- 图片全部下载失败时，错误信息带上首个源 URL；部分失败时 `warnings` 也带源 URL，便于人工抢救。
- 部分提示词失败时，`warnings` 标出是第几条提示词。
- 附件服务未返回 `mediaType` 时不再把已保存文件的类型置空；相关字段描述也更准确。
- 新增 MIT LICENSE、CHANGELOG、`.gitignore`；CI 覆盖 Node 20/22/24，并运行 `npm pack --dry-run` 校验发布内容。

## 1.3.0

- 批量提示词、文件命名前缀、manifest 账本与生图重试（见仓库 1.3.0 提交）。
