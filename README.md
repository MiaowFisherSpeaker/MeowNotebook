# MeowNotebook

把 cc(命令行 AI 编程助手)的对话变成本地网站:问答**渲染好公式**,可以整理成笔记、按主题总结、收藏、搜索;
会话页底部有输入框,直接接着对话(需要时也能打开那个 cc 的真实终端)。个人工具,与任何厂商无关,所有数据只在本机。

- [一、快速上手](#一快速上手)
- [二、QQ 机器人(可选)](#二qq-机器人可选)
- [三、客户端(Windows / macOS / Android)](#三客户端windows--macos--android)
- [四、版本与更新](#四版本与更新)
- [五、详细配置与自定义](#五详细配置与自定义)

---

## 一、快速上手

### 安装

```bash
git clone https://github.com/MiaowFisherSpeaker/MeowNotebook.git ~/projects/MeowNotebook
cd ~/projects/MeowNotebook && ./install.sh     # 卸载: ./install.sh --uninstall
```

依赖:Python ≥ 3.8、tmux、cc 命令行。装好后**新开一个终端**,下面的命令就能用了。

### 常用命令

| 命令 | 作用 |
|---|---|
| `cc` | 在**当前目录**开一个新的 cc 会话。网站会自动启动,不用另外开 |
| `ccr` | 在**当前目录**打开已有会话继续:列出这个目录的历史会话,选一个 |
| `ccls` | 列出正在运行的 cc 会话 |
| `cca [名字]` | 列出运行中的会话选择进入:↑↓ 选择、回车进入、`x` 结束会话(←→ 选取消 / 结束,回车确认)、`q` 退出;光标默认在网页上选中的会话(没在运行也会列出,选它就自动 `--resume`);给名字就直接进那个 |
| `ccweb` | 只启动网站,不开 cc |

网站地址 **http://localhost:8765**。在远程服务器上用的话,用 VS Code 端口转发或 `ssh -L 8765:localhost:8765 你的服务器` 访问。

关网页、断 SSH、离开终端,cc 都继续在后台运行:`ccls` 看还有哪些,`cca` 回去。

### 笔记

- **原始问答**:所有 cc 会话自动出现在侧栏(按目录分组),每轮"问 → 答",公式渲染好,过程文字和工具调用折叠起来。
- **整理版**:在 cc 里执行 `/qa-notes`,把这次对话整理成结构化笔记(公式统一成 LaTeX),网页上"整理版"标签查看。
  整理历史会话用 `/qa-notes <会话ID>`,网页上"复制 /qa-notes 命令"可以直接拿到这条命令。
- **总结**:侧栏"✦ 总结",写一句要求(比如"只要论文""我开发 MeowNotebook 的进展",留空 = 全部),
  选**某一天**或**一段时间**,cc 先按要求挑出相关的问答,再写一份总结(挑了哪些会话可以看、可以改)。历史总结都留着。用到的提示词见[这里](#总结的提示词)。
- **收藏**:每个问题右上角 ☆,侧栏"★ 收藏"汇总;收藏存的是快照,原始记录没了也还在。
- **复制为 Markdown**:正文里选中一段,右键 → 复制为 Markdown(公式、表格、代码块都还原成源码)。
- **搜索**:侧栏搜索框,左边切换范围:标题 / 提问 / 全文。

### 在网页上接着对话

- **设置 → 外观** 可以在经典、案头、星糖之间切换主题。明暗模式单独选择，展开 **客制化** 可以调整强调色、阅读宽度、密度和发送键。设置保存在当前浏览器或桌面客户端。
- 聊天中的 **添加文件** 支持选择本机文件、拖放，以及应用确实提供文件数据时的粘贴。可以看到每个文件的传输进度并单独取消。每条消息最多 5 个文件，每个最多 20 MiB。
  附件就绪后随消息发送。普通附件保存在会话实际工作目录的 `.meownotebook/uploads/`，由助手读取服务器上的文件路径；格式能否解析取决于助手的能力。
  DSH 支持原生读取 PNG、JPEG、WebP 和 GIF（最多 4 张、合计 6 MiB），超出图片额度的文件仍可按路径发送。
- **文件**面板可以上传到当前会话工作目录下的选定文件夹。点已有文件旁的 **＋** 可把路径加入会话。已确认传完但还未发送或保存的文件在服务器暂存一小时。

- 会话页底部是输入框:在本页打字,Enter 发送(Shift+Enter 换行),整条消息送进这个会话的 cc。
  打字不经网络,网络差也只影响"发送"那一下;没发出去的草稿留在本机。斜杠命令也可以直接发。
- 没在运行的会话,发第一条消息时自动以 `--resume` 在后台启动 cc。
- cc 正在回答时再发消息,默认**排队**:等 cc 答完再按顺序发。排队的消息列在输入框上方(#1、#2…),每条旁边有:
  - **引导**:不等了,马上插进正在进行的回答(cc 的 Ctrl+X Ctrl+S;Codex 也支持,agy 只能排队)。
    这类追问在记录里显示成 #6-1、#6-2…,问题地图里也有;
  - **✎** 拿回来修改、**✕** 删掉:文字回到输入框;输入框里已经有字时放进草稿箱并提示,不覆盖正在写的内容。
  网页关了排队照样发。
- **草稿箱**(输入框右下):存草稿、新建、编辑、删除、搜索,"放回输入框"拿出来接着用;存在本机,各个网页共用。
- cc 正在回答时可以点"停止"(= Esc);弹出选择菜单(确认、提问、`/model`…)时,选项显示在输入框上方,点一下就选。
  一次问多题和多选题也可以直接点选。长问题和选项可以滚动阅读，点 **展开查看** 可放大菜单。需要自己写答案时，收起菜单后在输入框里发送。
- 终端默认收起,点输入框右下的"打开终端"或 Ctrl/⌘+J 打开:那就是 cc 的真实终端,和本机终端完全同步。
- 侧栏项目名右边的 **new**:在这个目录开一个新会话。点 **工作树** 可以从指定 Git 提交另建一个独立工作树,新会话仍列在原项目下。
- 会话里的 **改动** 面板显示实际工作目录和 Git 分支,可以分别查看已暂存、未暂存和未跟踪文件的差异,或打开只读文件预览。
- 侧栏顶部的 **Claude / Codex / Antigravity / DeepSeek Harness** 标签按工具列出会话和数量，
  有会话在回答 / 在等你选择时亮一个点。选中哪个,项目上的 new 就用它打开(同样以 bypass 模式运行);
  只有其他命令行会话的项目收在列表底下的"其他项目"里,也能直接 new。运行中的会话标着"回答中 / 等你选择 / 运行中"。
  群聊生成的记录、Group Chat 工作区和 `.cache` 目录下的会话从 Notebook 会话列表和搜索中排除。
- **模型和思考强度**在输入框里选:底栏左边的按钮显示这个会话现在的模型 · 强度,点开选;或者输入 `/model`、`/effort`
  (后面会列出可选的模型 / 强度,`/model sonnet`、`/effort high` 这样直接写也行)。只对这个会话,同时记成这个命令行
  新会话的默认;cc 默认 **Opus 5.5 · medium**。cc 是走它自己的 /model 菜单按"只用于本会话",不会改 cc 的全局设置;
  Codex 是带着新参数接着这个会话(重新接上,记录不变)。没在运行的会话,下次在网页上启动时生效。
- 输入 `/` 会弹出命令候选(cc 还包括你的 skill),↑↓ 选,Tab / Enter 确认,Esc 关闭。
- `/usage`、`/status`、`/cost`、`/stats`、`/context`(Codex 是 `/status`):网页代你执行,抓下结果显示在输入框上方
  (用量、重置时间、花费、上下文占用等列成表,原文可展开),cc 里要按 Esc 才关的面板会自动关掉。
  - **Codex**:和 cc 一样——问答记录出现在侧栏(带 Codex 标签)、能整理成笔记、搜索、收藏、总结;
    没在运行的历史会话发消息时以 `codex resume` 在后台启动;回答中插进来的消息显示成 #n-1 这样的追问。
    网页开的 Codex 以 `--no-daemon` 运行(不用 codex 共享的后台服务),这样才能知道每个终端在哪个会话;
    会话正在别的 codex 窗口里打开时,网页会提示,不会再开一个进程同时写它。
    - **Codex 多账号切换**:在悬浮球 Codex 额度旁点 **切号**,或打开 **设置 → Codex 账号** 管理。
      只按快照切换 `$CODEX_HOME/auth.json`(不改 `config.toml`、无常驻进程、仅支持 `file` 凭据模式),存档保存在
      `data/codex-accounts/`(权限 700/600,不进仓库)。切换前会先把当前最新 token 同步存档(未存档会自动备份),
      默认拦住正在运行的 Codex 进程(支持一键结束 MeowNotebook 内的 Codex 终端再切换,记录保留;外部终端与群聊任务仍需先结束;
      如检测到 `codex app-server daemon` 会自动重启),切完自动刷新额度并记住各账号上次额度。
      **添加新账号**会在独立临时目录里执行 `codex login --device-auth`,不改动当前登录。
    - **Codex 原生侧栏讨论与通用「引用」**:在会话正文、侧栏回答、文件预览或工作区改动 diff 中划词会浮出工具条(右键菜单与每轮标题栏同样支持),
      可一键 **❝ 引用到主对话**(输入框上方以引用卡片形式挂载,保留 LaTeX 公式、Markdown 与代码行号,支持多段引用)或 **⑂ 侧栏讨论**。
      右侧停靠区的 **侧栏讨论** 面板(快捷键 `Alt+S` / `Ctrl+Shift+S`)基于 Codex 原生 `thread/fork`（带 `lastTurnId` 精确从指定轮次分叉）
      运行在 `read-only` 只读沙箱中——可读代码、跑只读检查命令,但绝不改写项目文件、不干扰主会话开发进程;支持多子主题切换、按需启动与空闲自动退出、
      一键 **✦ 总结并带回主对话**、**提升为主会话** 或删除清理。
  - **agy**:读取 Antigravity CLI 本机保存的问答,使用会话标题或第一条提问。历史会话可以搜索、收藏和用
    `agy --resume` 继续。Linux 上的运行中终端会自动关联到对应的会话标签。问答里的本地文件链接在 Notebook
    中打开预览,网页链接用浏览器打开。
  - **DSH**:从侧栏 **DeepSeek Harness** 标签进入。用项目旁的 **new** 或 **从目录新建 DSH 会话** 开始，
    可以导入历史、续聊、排队、引导、中断、发图片、换模型及思考强度。`/status` 显示该会话的状态和 token 用量。
    同一目录的新会话会归到 DSH Web 的同一个工作区。
    在输入框旁点 **在 DSH Web 打开此会话**，即可在 3080 打开同一个会话。即使还没发送第一条消息，Web 侧栏没有列出这个空会话，也能直接打开。
    侧栏的 **打开 DSH Web** 保留 Web 上次的选择。已归档的会话可以点 **恢复到项目列表**。
    等待确认时，输入框上方会显示工具、原因和可用的调用参数。可以 **仅允许这一次**、**拒绝** 或回答 Agent 的提问。
    两端共享请求，在一端处理后，另一端会自动更新。事件连接不可用时，仍可点 **打开 DSH Web** 处理。

项目列表会过滤临时目录根及其下一级的非 Git 工作目录（如 `/tmp/ccnb-agy-…`），也会过滤有明确子代理标记的 Codex 和 DSH 会话。原始记录保留在各 CLI 中。

### DeepSeek Harness（可选）

适配版本为 `@deepseek-ai/dsh@0.2.2-rc.5`。需要 Node.js ≥ 24.9，以及读取压缩历史用的 `zstd` 命令。

```bash
npm install -g @deepseek-ai/dsh@0.2.2-rc.5
python3 dsh.py serve
```

`dsh.py serve` 启动监听在 `127.0.0.1:3080` 的官方 DSH Web，并把启动令牌存进 `~/.dsh/meownotebook-web-token`。
在 Notebook 的 DSH 标签页点击 **打开 DSH Web**，或从 [Notebook 登录入口](http://localhost:8765/dsh) 打开。
这两个入口会用服务当前的启动令牌登录 DSH Web。指定会话跳转依赖 `dsh.py serve` 加载的 `dsh-web.mjs` 插件和浏览器本地存储。
升级 DSH 前请等正在执行及等待批准的任务结束，停止 DSH Web 后再升级并重新启动，避免正在运行的服务加载到另一版本的前端插件。
进入后可在模型设置里登录 DeepSeek 或添加 API Key。远程浏览器需要转发
`8765` 和 `3080`，桌面客户端可自动转发 DSH 端口。[DeepSeek Harness 官方仓库](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5)

`DSH_HOME` 可指定 DSH 资料目录，`DSH_BIN` 可指定可执行文件。两个服务需使用相同的 `DSH_HOME`、`CCNB_DSH_PORT`
和 `CCNB_DSH_TOKEN_FILE`（使用默认值时无需设置）。Notebook 通过只读方式读取 DSH 记录。

- DSH 历史可搜索、收藏和导出。点 **生成整理版** 用 DSH 写笔记，在总结页也能选择 DSH 来生成总结。
- 群聊人物的模型可选 DeepSeek Harness。群聊调用保留权限设置、查记录和用量统计。
- 如已配置 QQ 机器人，发 `/new dsh [目录]` 可切到 DSH，发 `/new claude [目录]` 可切回 Claude Code。

### ⚠ 必看

1. **`cc` 以 bypass 模式运行**(`--dangerously-skip-permissions`):执行命令、改文件都不再询问,只在信任的目录用。
2. **网站 = 免密的 bypass 终端**。它只监听本机;**不要把 8765 端口暴露到公网**。
3. **`cc` 遮住了 C 编译器** `/usr/bin/cc`(只影响交互式 shell,`make` 不受影响)。要用编译器就 `command cc` 或 `gcc`。
4. 继续历史会话请用 `ccr`。先 `cc` 再在里面 `/resume` 会多留下一个空白会话(网站会隐藏它,cc 自己的列表里看得到)。

### 群聊

左边图标栏的"群聊"(`#/g`)是单独的一页。Claude、Codex、Gemini(agy) 和 DeepSeek Harness 都可以作为群成员，你是群主。

在 **群设置** 里勾选成员,并选择 **跟进人** 和 **汇报人**。例如只勾选 Codex 和 DeepSeek Harness,让 Codex 派活、DeepSeek 写报告。
如果还没有 DeepSeek Harness 人物,在 **成员** 里勾选 **DeepSeek Harness**,保存时会创建默认人物。也可以在 **人物 → 自己填一个** 里设置自己的名字、型号和人设。**人物** 里还能选择用于 AI 起草和 QQ 传话的辅助命令行。

- **按项目分组**:项目就是工作目录,每个项目里可以建多个群;人物是全局的,一个人可以进多个群。
- **自由聊**:没有固定分工,每个成员自己决定说话还是跳过。你说一句话后默认最多发言 12 次就休息,
  输入框上面随时能改(0 = 不限);单次发言最长时间、每群和全站的每日调用上限也都能改,群设置里有闲聊 / 深入讨论 / 长任务三档。
  一次发言 = 一次命令行调用,里面可以搜索、打开网页很多次,最后发 1~3 条消息;用的是你登录的订阅 / 额度,不留会话记录。
- **AI 帮你填,你来审**:建群、人设、任务都可以说一句话让 AI 起草,草稿在你确认之前不生效。
- **两种模式**(群设置):*闲聊*——短句、自由聊,纯确认("收到"之类)会被拦掉;*攻坚*——跟进人(默认 Claude)先查记录交底、出计划给你过目,
  之后每一步看进展动态派活,同一批人并行写、互相看不见,再互相挑刺,最后由汇报人写长报告、其他人审一遍改一版,存在 `data/groups/<群>/reports/`。
  缺信息要写明假设分情况往下做,没人干活之前不许停下来等你;次数快用完时一定先交付。
- **省额度**:攻坚时 Claude 只派活、裁定、验收(这一步只读、不上网),查原文、核数、写稿派给 Codex / Gemini;你说一句话后 Claude 默认最多调用 8 次、亲自干 1 份活,多的改派(群设置里能改)。
  聊天记录只给用得上的全文,其余一行一条、按编号能查全文。每次调用的 token 都有记录,折算后显示在消息和群名下面(只用来比较,不是账单)。
- **产出页**:攻坚群默认打开这一页,不用翻讨论。要交给你的东西按份登记,正文逐字存成文件、每改一次一版,能看、复制、下载,附图和数据;标草稿 / 定稿。
  他们每次停下(包括额度用完、等你拍板、出错)都会写一张收尾单:结论、等你决定的、没做完没核实的;汇报人写不了就换人,都不行由程序按任务列表写。
- **任务不用先定死**:在群里聊,跟进人(默认 Claude)随时增加、改写、换人、标状态;任务没完时会自己跟进,跟两次没人动就停。
  每次变动都有记录。你定为完成 / 不做的,成员不能再改;也可以设成都要你验收。
- **记忆跟着人走**:默认只有记下它的群能用,放开到本项目 / 所有群要你批准。
- **链接核实**:消息里的链接标着"已打开 / 未打开",是程序按工具记录判断的。agy 在这种模式下打不开网页,它的链接一律是"未打开"。
- **汇报**:由指定成员写。自动时优先选群里的 Gemini,失败时由其他群成员代写并注明。
- **型号和思考强度**:每个人物单独选;auto = 跟着命令行自己的设定(cc、codex 用网页新会话的默认或它自己的配置,agy 读它自己的设置)。
- **终止**:马上停掉并封存这次聊天,可以顺便写汇报;下一句话开始新话题,任务和记忆留着。
- **权限**(每个人物单独设):*auto* 用各自命令行的完整能力——Claude 在项目目录里以 auto 模式读写、跑命令、用 skills;Codex 用自己的配置,读整个项目、跑命令,
  沙箱只让写 `groupchat/codex/`;agy 能读项目和搜索(无界面模式跑不了命令、写不了文件)。也可以收紧成 *只读* / *只聊*。邮箱、网盘一类的账号连接不开。
  Claude 每次发言前后各拍一张项目快照(影子 git,不碰项目的 .git;忽略的文件和 300 KB 以上的不含),改了哪些文件可以看、可以撤销。命令的其他影响不能撤销。
- **查记录**:成员都能查会话、收藏、整理版、群聊(群设置里选"本项目"/"所有项目"/不给),像密钥的内容会隐去;原文会发给对应厂商。
  互相纠偏:结论注明出处,互审时拿原文核对;跟进人维护一份"共识",每次发言都带上。
- **QQ 传话**:给机器人发 `/g 让鸟声群再查一下许可`(或直接提群名),会把原话传进群里,聊完把汇报发回来;只发 `/g` 列出所有群。
  判断传给哪个群的那一步不带任何工具,也看不到群里的内容。超过 QQ 的回复时限就先存着,你下次发消息时补发。

数据在 `data/groups/`,删掉的群移到 `data/groups/.trash`。测试:`python3 -m unittest tests.test_groups`。
发言机制参考了 MIT 许可的 [ai-chatroom](https://github.com/Moris-kr/ai-chatroom)。

---

## 二、QQ 机器人(可选)

在 QQ 私聊里直接和 cc 对话。MeowNotebook 的服务器自己连 QQ 开放平台(官方机器人),不需要别的桥接程序;
没配置时完全不启用。

### 配置

1. 在 [q.qq.com](https://q.qq.com) 创建一个机器人(这一步要你自己在网页上做)。
2. 在 MeowNotebook 目录里开 cc:

   ```bash
   cd ~/projects/MeowNotebook && cc
   ```

   然后跟它说:

   ```text
   帮我配置 QQ 机器人,不要在会话中明文显示 AppSecret
   ```

   它会带你做完剩下的步骤。AppSecret 要在你自己的终端里运行 `python3 ccnb.py qq setup` 输入(不显示),
   不要直接发在对话里:对话会被记录,也会显示在网站上。

想自己动手,见第五部分的 [QQ 机器人手动配置](#qq-机器人手动配置)。

### 使用

直接发消息就是提问(第一次自动开新会话,目录是 `work_dir`)。命令:

| 命令 | 作用 |
|---|---|
| `/new [目录]` | 开一个新会话 |
| `/where` | 当前会话和网页链接 |
| `/stop` | 打断正在运行的回答 |
| `/help` | 说明 |

- QQ 里的对话就是普通的 cc 会话:侧栏标 "QQ"(可以按来源筛选),也能在网页上接着聊。
  会话正开在网页终端里时 QQ 不会去抢,会回复提示;QQ 正在回答时,网页也会等它答完。
- QQ 不渲染 Markdown 和公式,机器人会让 cc 用 Unicode 写公式;回答太长时分几条发,其余到网页看。
- **QQ 的限制**:机器人只能回复你发来的消息(60 分钟内,每条最多回 5 次),不能主动找你。
  所以网页上的"发送到 QQ"(整理版、总结)只在你最近给机器人发过消息的 60 分钟内能用。

### 连不上 / 收不到消息

- 侧栏 **● QQ** 是红的:指针移上去看错误。以前能用、现在连不上,多半是 QQ 开放平台改了规则,
  看 [QQ 机器人文档](https://bot.q.qq.com/wiki)的公告,或者 cc-connect 的 QQ 适配
  [最近的改动](https://github.com/chenhg5/cc-connect/commits/main/platform/qqbot)找线索。
- 连上了但收不到消息:先停掉网站,运行 `python3 ccnb.py qq probe`,它只连接并打印 QQ 发来的所有事件。
- 还是不行,或者发现 bug,欢迎到 [Issues](https://github.com/MiaowFisherSpeaker/MeowNotebook/issues) 提 issue。
  附上 ● QQ 悬停显示的错误和 `data/server.log` 里 `qqbot:` 开头的几行;**不要贴 AppSecret**。

---

## 三、客户端(Windows / macOS / Android)

### Windows 和 macOS

网站跑在服务器上(Linux / macOS,装好本项目)。桌面客户端只是一个很薄的壳:**登录界面填服务器的 SSH 信息,
它按你列出的规则做端口转发(和 `ssh -L` 一样),然后打开转发过来的网站**。网页由服务器提供,
所以只改网页(`static/`、`ccnb.py` 等)不需要重新安装客户端,网站更新后客户端重新加载(Ctrl/⌘+R)就是新界面。

- **下载**:[Releases](https://github.com/MiaowFisherSpeaker/MeowNotebook/releases) 里的 `*-setup.exe`(Windows)或 `.dmg`(macOS,Intel 和 Apple 芯片通用)。
  正式版在最新的 `vX.Y.Z` Release 里;开发版在预发布 `app-dev` 里(应用名 "MeowNotebook Dev",可与正式版同时安装)。
- **登录**:主机 / IP、SSH 端口、用户名,用**密码**或**私钥**(私钥留空 = 用 `~/.ssh` 下默认的 id_ed25519 / id_ecdsa / id_rsa)。
  SSH 是客户端自己实现的,不需要系统里装 ssh。
  - 第一次连接会显示服务器指纹请你确认,以后指纹变了会拒绝连接并提醒(防止有人冒充服务器)。
  - 勾选"记住"时,密码 / 私钥口令存进系统钥匙串(macOS 钥匙串、Windows 凭据管理器),不写进配置文件。
- **端口转发**:每个连接有一张转发表,默认一条 `本机 8765 → 服务器 127.0.0.1:8765`(网页)。
  可以再加别的(比如 Jupyter 8888、TensorBoard 6006),表下面实时显示等价的 `ssh -N -L … user@host` 命令。
  连上后登录界面顶部列出每条转发的状态(转发中 / 本机端口被占用)和连接数;网页左下角的 🔌 按钮也能看到。
  转发表里的本机端口被占用时直接报错,不会悄悄换端口。
- **自动转发**(和 VS Code 一样,默认开,登录界面可关):网页终端里、或由 cc 启动的程序(hexo、`http.server`、Jupyter…)一开端口,
  客户端几秒内就转发到本机,程序关了就撤掉;网页左下角 🔌 列出它们,可直接打开。
  点网页里的 `http://localhost:端口` 链接时,没转发的也会先转发再用系统浏览器打开。
  本机优先用同一个端口号,被占用时换一个(链接会跟着换)。只监听 127.0.0.1。自动发现端口需要服务器是 Linux。
- **从 VS Code 导入**:"从 VS Code / SSH 配置导入"读取 `~/.ssh/config`(VS Code 的 Remote - SSH 用的就是它),
  以及 VS Code / Cursor 设置里 `remote.SSH.configFile` 指定的文件:HostName、User、Port、IdentityFile、LocalForward 都会带过来。
  用了跳板机(ProxyJump)的主机暂不支持,会标出来。
- **切换服务器**:菜单 / 托盘"切换服务器 / 端口转发"(Ctrl/⌘+Shift+L),或网页左下角 🔌 → "切换服务器 / 管理转发"。
  回到登录界面时连接保持着,可以"回到网页"或"断开"。
- **隐藏到托盘**:菜单"隐藏到托盘"(Ctrl/⌘+H)后窗口收进系统托盘(macOS 是菜单栏),单击托盘图标找回;
  再次打开应用也会把原来的窗口显示出来。关闭窗口 = 退出(转发随之断开)。
- 网页里"新标签页打开"的链接用系统浏览器打开(转发在本机,浏览器也能访问);下载保存到"下载"文件夹。
- 客户端自己的更新:启动时检查,有新版本**询问**你是否更新;菜单里"自动更新应用"打开后才会自动装(默认关)。
- 正式版和开发版是两个独立的应用("MeowNotebook" / "MeowNotebook Dev"),可以同时安装。

**下载时提示"危险" / "不常下载"**:安装包没有代码签名证书(要花钱向证书机构买,并验证身份),
Windows SmartScreen 和浏览器对没签名、下载量少的新文件一律这样提示,并不是检测到了病毒。
在浏览器里选"保留",运行时点"更多信息 → 仍要运行"。想确认文件确实是本仓库构建的、没被改过:

```bash
gh attestation verify MeowNotebook_1.0.0_x64-setup.exe -R MiaowFisherSpeaker/MeowNotebook   # GitHub 签发的构建来源证明
certutil -hashfile MeowNotebook_1.0.0_x64-setup.exe SHA256                                     # 和 Release 里 SHA256SUMS-Windows.txt 对照
```

macOS 包同样没有苹果开发者签名:第一次打开在"访达"里**右键 → 打开**;提示"已损坏"时运行 `xattr -cr "/Applications/MeowNotebook.app"`。

自己构建:装好 Rust 和 Node.js,`cd app && npm ci && npm run build`(开发版 `npm run build:dev`)。
Windows 只能在 Windows 上打包,macOS 只能在 macOS 上打包;平时由 GitHub Actions 自动构建(见下一节)。

### Android

Android 客户端支持 **ARM64 手机和平板**，最低 Android 7.0，建议使用最新的 Android System WebView。
网站仍在服务器上运行。服务器先启动 `ccweb`，手机上填写 SSH 主机、端口和用户名，用密码或系统文件选择器选取的私钥登录。
首次连接时请核对主机指纹。默认不保存凭据，勾选“记住”并成功登录后，应用会使用 Android Keystore 中的密钥加密保存凭据。
取消勾选并保存，或删除连接，就会清除对应的凭据。

- SSH 默认将手机的 `localhost:8765` 转到服务器的 `127.0.0.1:8765`，支持添加转发和自动转发。手机上其他应用也能访问这些本机端口，使用结束后请断开。
- 打开网页侧栏底部的 **服务器连接与端口转发** 可查看端口、切换服务器或断开。系统返回键先回退站内页面，再回到连接管理页。更新服务器上的 `static/` 后才会出现侧栏入口。
- SSH 连接期间运行前台服务，切到其他应用可以继续转发。系统省电策略、网络变化或从最近任务中划掉应用都可能中断连接。
- 也可直接打开 HTTPS 网站。明文 HTTP 只允许手机本机的 `localhost` 和 `127.0.0.1`。访问局域网时，按系统提示授权。
- 从 [Releases](https://github.com/MiaowFisherSpeaker/MeowNotebook/releases) 下载已签名的 `*_arm64-v8a.apk`，用同一通道的新 APK 覆盖安装更新。正式版、开发版和临时测试版使用不同包名。

**本地构建**需要 Node.js 22、Rust、JDK 21 和 Android SDK 命令行工具。配置好 `JAVA_HOME`、`ANDROID_HOME` 后，在 Linux 上运行以下命令。

```bash
sdkmanager "platforms;android-36" "platforms;android-37.0" "build-tools;36.0.0" "build-tools;37.0.0" "ndk;27.3.13750724"
export NDK_HOME="$ANDROID_HOME/ndk/27.3.13750724"
rustup target add aarch64-linux-android
cd app
npm ci
npm run android:init
v="$(cat ../VERSION)-test.1"
npm run android:apk -- --config "{\"version\":\"$v\"}"
bash android/sign.sh "$v"
```

安装包和 SHA-256 校验和保存在 `app/src-tauri/target/android/`。修改原生界面或服务时编辑 `app/android/`，然后重新运行 `npm run android:init`。
`src-tauri/gen/` 下的 Gradle 工程由脚本生成。每次测试签名都会生成新的临时密钥，安装另一份测试版前需要先卸载旧测试版，原有测试版的连接配置会随之清除。

---

## 四、版本与更新

- 版本号写在仓库根目录的 `VERSION`(语义化版本 `主.次.修订`)。正式版是 tag `vX.Y.Z`;不在 tag 上的提交显示为 `X.Y.Z-dev+提交号`。
- **网站的更新**:网页左下角 ⚙ → 设置 → 版本与更新。
  - 通道:**正式版**跟最新的 `vX.Y.Z`;**开发版**跟 `main` 分支的每次提交。
  - 每 6 小时检查一次(`git fetch`),有新版本时页面顶部提示,点"更新"才更新;**自动更新默认关**。
  - 更新只做快进(`git merge --ff-only`),然后自动重启网站;cc 会话在 tmux 里,不受影响。
    本地改过代码、或有自己的提交时不会动它,只提示原因。
  - 环境变量 `CCNB_UPDATE=off` 关掉检查,`CCNB_UPDATE_HOURS` 改检查间隔。
- **发布新版本**(维护者):

  ```bash
  python3 scripts/release.py 1.2.0       # 改各处版本号、写 CHANGELOG.md、提交并打 tag(不推送)
  git push && git push origin v1.2.0     # 推送后 GitHub Actions 构建 exe / dmg / APK 并发布 Release
  ```

  开发版客户端:GitHub 上 Actions → 客户端（Windows / macOS / Android）→ Run workflow,发布到预发布 `app-dev`。
  桌面端更新包使用仓库 Secret `TAURI_SIGNING_PRIVATE_KEY`，如有口令还需 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

  **Android 签名**使用独立的[应用签名密钥库](https://v2.tauri.app/distribute/sign/android/)。请离线备份并持续使用同一把密钥。
  在仓库 Settings → Secrets and variables → Actions 添加 `ANDROID_KEYSTORE_BASE64`（密钥库文件的 Base64）、`ANDROID_KEY_ALIAS` 和 `ANDROID_KEYSTORE_PASSWORD`。
  若密钥口令与密钥库口令不同，再添加 `ANDROID_KEY_PASSWORD`。签名成功后 APK 和校验和随桌面端一起上传 Release。
  未配置 `ANDROID_KEYSTORE_BASE64` 时，只在该次 Actions 运行的 **Artifacts → android-arm64** 提供可安装的临时测试版。

---

## 五、详细配置与自定义

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CCNB_PORT` | `8765` | 网站端口 |
| `CCNB_HOST` | `127.0.0.1` | 监听地址(不要改成公网地址) |
| `CC_BIN` | `claude` | cc 命令行的可执行文件名 |
| `CC_HOME` | `~/.<CC_BIN>` | cc 的数据目录(会话记录在其下 `projects/`) |
| `CCNB_ALLOWED_HOSTS` | — | 额外允许的主机名,逗号分隔(经反向代理访问时用) |
| `CCNB_MOUSE` | — | 设为 `off`:`cc` / `cca` 进入的终端不开鼠标上报(见下) |

**Windows 的 PowerShell / cmd 里鼠标乱码**:经 ssh 用 `cc` 时,移动鼠标可能在输入框里打出 `[<35;12;5M` 这类文字。
在服务器的 `~/.bashrc` 里 `export CCNB_MOUSE=off` 即可(滚动改用 tmux 的 `Ctrl-b [`);网页终端不受影响。

### QQ 机器人手动配置

也是 cc 帮你配置时照着做的步骤:

1. q.qq.com 上:
   - 记下机器人的 AppID / AppSecret;
   - 开发设置:把服务器的公网出口 IP(`curl ifconfig.me`)加入 IP 白名单;
   - 沙箱配置:把自己的 QQ 加为私聊测试成员,**扫码**打开和机器人的私聊。
2. 在**自己的终端**里(不要在 cc 里用 `!`)运行 `python3 ccnb.py qq setup`:输入 AppID、AppSecret(不显示)和
   QQ 里新会话的工作目录。它会先向 QQ 验证,通过后才写入 `data/qqbot.json`(权限 600,不进仓库)。
3. 重启网站:结束旧的 `ccnb.py serve` 进程,再 `ccweb`。侧栏顶部出现 **● QQ**,绿色 = 已连接。
4. 在 QQ 里给机器人发一条消息,网页侧栏会出现"QQ 用户 … 发来:… [允许]",确认是你自己再点允许。
   **不要允许别人**:机器人以 bypass 模式运行 cc,能在这台机器上执行命令。

### QQ 机器人的全部选项(`data/qqbot.json`)

| 键 | 说明 |
|---|---|
| `app_id` / `app_secret` | QQ 开放平台的 AppID / AppSecret |
| `allow_from` | 允许使用的用户 openid 列表;空 = 谁都不响应(网页上一键允许) |
| `work_dir` | 新会话的工作目录 |
| `sandbox` | `true` = 连沙箱环境 |
| `permission_mode` | cc 的权限模式,默认 `bypassPermissions`;想让它只能读,改成 `default` |

### 总结的提示词

"✦ 总结"分两步调用 `cc -p`(不带工具、不保存会话),提示词都在 `ccnb.py` 里,`{span}` 是日期范围,`{topic}` 是你写的要求:

1. **挑选**(`SUMMARY_FILTER_PROMPT`):只给 cc 一份目录(每个会话的标题,每轮问和答的开头),让它按要求挑出相关的轮次。
   要求留空(= 全部内容)时跳过这一步。
2. **总结**(`SUMMARY_PROMPT`):只把挑出的轮次连同完整回答交给 cc,要求在原文前后各说一遍:

```text
下面是我在 {span} 和 cc(命令行 AI 编程助手)的问答记录,按会话分组,每轮是"问"和"答"。
这些记录已经按我的要求挑过一遍,但仍可能夹带无关内容。请按我的要求写一份总结。我的要求:{topic}

- 只总结和要求相关的会话与问题,无关的忽略;一条相关的都没有就直接说明。
- 用中文 Markdown:开头 3-5 条要点,然后按主题分节(## 标题),每节末尾用"来源:"列出会话标题。
- 公式用 LaTeX(行内 $...$,独立 $$...$$)。
- 忠实于记录,不编造记录里没有的内容;记录里后来被纠正的结论以纠正后的为准。
- 直接输出总结正文,不要寒暄,不要说"以下是总结"。
```

总结页上的"纳入 N/M 个会话"可以展开查看挑了哪些会话;挑错了就改勾选,点"按勾选重新生成"
(这时跳过挑选,用勾选会话在这段时间里的全部提问)。问答原文超过 40 万字时,会逐步缩短每轮回答再交给 cc。

### 整理版的写法

`/qa-notes` 的整理规则(改写成什么结构、公式怎么写、哪些轮次略去)都在 `skill/qa-notes/SKILL.md`,直接改它就行。

### 更多命令

```bash
ccd                 # 和 cc 一样,但只在后台启动,去网页上用
cc -c               # cc 后面的参数原样传给 cc(-c / --resume <ID> / --model …)
```

`ccnb.py` 是网站背后的脚本,一般用不到:

```bash
python3 ccnb.py serve              # 前台启动网站(ccweb = 后台启动)
python3 ccnb.py list               # 终端里列出会话(● 进行中,✎ 已整理)
python3 ccnb.py extract --current  # 导出当前会话问答(Markdown,/qa-notes 用它)
python3 ccnb.py link               # 当前会话的网页链接(--turn N 指定某一轮)
python3 ccnb.py pending            # 今天更新过、还没整理完的会话
python3 ccnb.py qq setup           # 配置 QQ 机器人(交互式,AppSecret 不显示)
python3 ccnb.py qq probe           # QQ 机器人排查
python3 ccnb.py codex status       # 查看 Codex 账号库、当前登录与运行中进程
python3 ccnb.py codex save [备注]  # 保存当前 live auth.json 到账号库
python3 ccnb.py codex add [备注]   # 用隔离临时目录执行 device-auth 添加新账号
python3 ccnb.py codex use <账号>   # 切换账号(--stop-terms 可先结束 Notebook 内 Codex 终端)
python3 ccnb.py codex rename <账号> <新备注>
python3 ccnb.py codex remove <账号> # 仅删除存档,不登出当前登录
```

不想让 `cc` 遮住 C 编译器,就改 `shell/cc.bash` 里的函数名。

### 功能细节

**网页终端**

- `cc` 把会话放进专用的 tmux(`tmux -L ccnb`),网页底部接的是**同一个**会话,两边画面和输入完全同步;
  只转发终端字节,不额外消耗 token。两边同时连着时,窗口尺寸跟随最近操作的那一边。
- "结束会话"关闭这个 cc(记录保留)。

**布局**

- 左边的图标栏:会话、文件、终端、收藏、总结,下面是 QQ 状态、节能模式和设置。点面板图标显示 / 收起它。
- 会话、文件、终端都是可以移动的面板:**拖动面板的标题**放到左侧、右侧或底部,同一处的多个面板变成标签页;
  也可以点标题栏右边的"⋯"选择移到哪里。拖边缘调整大小;布局会记住,设置里可以恢复默认(会话、文件在左,终端在底部、收起)。
- Ctrl/⌘+B 收起 / 展开左侧,Ctrl/⌘+J 收起 / 展开终端(焦点在终端里时不拦截,cc 自己要用 Ctrl+B)。
- 改变布局时正文变窄 / 变宽,正在读的那段文字保持在原来的位置。窄屏（手机）上会话、文件放在抽屉里，终端从底部打开。
  点终端标题栏的 **收起** 可以隐藏终端，后台会话继续运行。手机单独记住终端开关和拖动调整的高度。
- 点悬浮球查看延迟和额度。详情右上角的 **×** 随时可以关闭面板。
- 设置里可以选主题(跟随系统 / 浅色 / 深色)。
- 网络差时敲的键不会丢:每次输入都等服务器确认,断线重连后补发,不会重复。等太久状态栏会提示,
  断开超过 30 秒的输入不再补发并提示重新输入;页面其余请求连续失败时右下角显示"网络不稳定"。
- 会话正被别的 cc 进程使用(别的终端,或者 QQ 正在回答)时,"在此继续对话"会禁用,避免两个进程同时写同一会话。
  依据是 cc 自己登记的运行中进程(`~/.claude/sessions/<pid>.json`);cc 太老没有这份登记时,看记录 60 秒内有没有被写过。
- 终端里 `/resume`、`/clear` 换了会话,页面自动跟过去。判断"终端此刻在哪个会话"的优先级:
  输入框上边框的会话标题 → cc 登记的进程当前会话 → `hook.py` 记在 `data/panes/` 的会话 → 启动参数。

**问题地图 · 定位**

- 问答左侧的横条是问题地图(最多 15 根,滚轮翻动),指针移上去浮出附近几问,点击跳转;整理版里是标题地图。
- 打开会话直接跳到最新一问;链接 `#/s/<会话ID>/<轮次>` 跳到指定轮。

**搜索**

- 标题:只在浏览器里过滤,不请求服务器;提问:所有会话里你问过的问题;全文:提问 + 回答 + 整理版。
- 多个词用空格分隔,同一轮里全部出现才算命中;点击结果跳到那一轮并高亮。第一次搜索要解析全部会话,稍慢。

**图片与文件**

- 你粘贴的图片显示在问题下方;cc 查看过的图片折叠在回答下方。Markdown 里引用的本地位图会直接显示(不放 SVG)。
- 侧栏"文件"标签:只读浏览目录,预览 Markdown(渲染公式)、代码、图片和 PDF。PDF 可在 Notebook 内连续上下滚动,也可以用「上一页」「下一页」翻页。只渲染可见页和相邻页。对话里的文件路径可以点击打开并定位到行。
  只读,原始文件一律以纯文本 + CSP sandbox 返回,HTML/SVG 不会在本站执行。

**安全**

- 网站只监听 127.0.0.1;WebSocket / POST 要求同源,且只接受 localhost 主机名(防止别的网站或 DNS rebinding 连上本地终端)。
- 确需远程直连时,先在前面加带登录认证的反向代理,并用 `CCNB_ALLOWED_HOSTS` 放行它的主机名。

### 数据在哪

- 读取:cc 数据目录下的 `projects/*/*.jsonl`(cc 自己的会话记录,只读)。
- 写入(都在 `data/`,不进仓库):`notes/` 整理稿、`summaries/` 总结、`stars.json` 收藏、`panes/` 终端↔会话对应、
  `codex-accounts/` Codex 账号快照(权限 700/600)、`codex-sides.json` Codex 侧栏讨论注册表、`qqbot.json` / `qqbot-state.json` QQ 机器人配置和状态、`server.log` 日志。
- 卸载(`./install.sh --uninstall`)不会删除 `data/`。

### 项目结构

| 文件 | 内容 |
|---|---|
| `ccnb.py` | 会话解析、网站服务、命令行(只用 Python 标准库) |
| `term.py` | tmux 会话管理、网页终端的 WebSocket 桥接 |
| `qqbot.py` | QQ 机器人(可选) |
| `quota.py` | 悬浮球里三个 agent 的额度(用它们自己的命令查,不耗 token) |
| `codex_accounts.py` | Codex 多账号切换(只切 `auth.json`、切前同步 token、隔离 device-auth 登录) |
| `codex_side.py` | Codex 原生侧栏讨论(基于 `codex app-server` 的只读 `thread/fork`、流式对话与结论收敛) |
| `hook.py` | 挂在 `cc` 启动的进程上的 hook,记录终端当前所在会话 |
| `updater.py` | 版本号与网站自身的更新(检查、快进、重启) |
| `app/` | 桌面和 Android 客户端(Tauri)，`android/` 安卓端原生代码，`ui/` 登录界面,`src-tauri/src/tunnel.rs` SSH 端口转发 |
| `scripts/release.py` | 发布新版本:统一版本号、CHANGELOG、打 tag |
| `static/` | 前端(原生 JS;marked、DOMPurify、KaTeX、xterm.js、highlight.js、字体都在 `static/vendor/`,离线可用) |
| `skill/qa-notes/` | `/qa-notes` 的整理规则 |
| `shell/cc.bash` | `cc` / `ccr` / `cca` / `ccls` / `ccweb` / `ccd` 的定义 |
| `install.sh` | 安装 / 卸载:把上面的命令接入 shell,把 `/qa-notes` 链接到 cc 的 skills 目录 |
