# Telink TL721X（2.4G Mesh Audio）适配说明

这一路把 **Telink TL721X mesh-audio EVK**（Eclipse 工程 + GNU make + BDT 命令行 SWS 烧录 +
设备 shell 身份）接进平台。声明在 `targets/telink_target.py`，契约测试在
`tests/test_telink_target.py`。

```text
preflight → build → flash → verify → debug-check
```

## 1. 它和另外两个参考适配**不一样**的三件事

都实测过，**换个人来改很容易改回去**，所以写在这里。

### 1.1 构建与烧录都由**一个 .ps1** 驱动

这一路跑的是 SDK 仓库里的 `tools/sws-flash/flash-sws.ps1`：

| 步骤 | 脚本怎么做的 |
| --- | --- |
| build | 把工具链与 cygwin 塞进 PATH，跑 `make all`，核整包产物 |
| flash | BDT 命令行三条：`lf 0 0`（解锁）→ `wf 0 -i <img>`（写入）→ `rst -f`（复位） |

**为什么不让声明直接写命令**：这两个知识都属于**本机工具链**，而且烧录是三条命令
（不是一条）、构建要先配 PATH。塞进声明会变成一堆引号拼接，还不如收在一个脚本里。
声明只引用"脚本在哪"（台架键），判据仍在声明里。

### 1.2 身份走**平台原生 JSON 协议**

设备答的是 `@PWINFO {"project":…,"build_id":…}` —— 这**正是**平台 §6.1 定的回应格式，
所以解析器直接复用 core 的纯函数（`identity.parse_pwinfo`），不像另外两个参考适配那样
自己写一条明文正则。

### 1.3 只读开口**不许碰 DTR/RTS**（与 stm32 那条参考实现**相反**）

stm32 的 `read_only_port` 按 `dtr=False` / `rts=False` 来"不复位"；这块板是 **USB CDC**，
实测把 `dtr` 显式置 `False` 会让它**完全不回数据**（现象是 RX=0，很容易被误判成"板子没响应"）。
保持驱动默认（DTR=True）才读得到 —— 而 CDC 上拉 DTR 并**不会**复位 MCU：复位是显式动作
（SWS 的 `rst` 命令）。测试里有一条源码级判据钉住这件事。

## 2. 怎么配置这台机器

四个值，都**不写进仓库**（本机事实）：

| 槽 | 环境变量 | 说明 |
| --- | --- | --- |
| `tools.telink_script` | `PW_TELINK_SWS_SCRIPT` | SDK 仓库里 `tools/sws-flash/flash-sws.ps1` 的完整路径 |
| `tools.powershell` | `PW_TELINK_POWERSHELL` | `powershell.exe` 的**完整路径**（平台按"文件在不在"判工具，裸名字不算） |
| `projects.tl721x-mesh-audio` | `PW_TELINK_PROJECT` | SDK 的 `release_sdk` 目录 |
| `devices.tl721x.port` | `PW_TELINK_PORT` | shell 那个口（**端口号会变**） |

两条路都能填：**本机台架文件**（`bench.example.json` 抄成 `bench.local.json`，已被
`.gitignore`）或**环境变量**。取值梯子是「台架文件 → 环境变量 →（没有兜底）」。

⚠️ **两个已知的坑**（都是平台侧的行为，记在这里免得再踩）：

1. **台架文件里只填自己那几格 ⇒ 普通 `check` 会红**：平台会对**每一份**已声明目标
   逐键校验，于是 STM32 的 IAR 路径、ESP32 的 pio 都会被算成"这一趟没配上"。
2. **环境变量会漏进平台的测试**：`tests/test_web_acceptance.py` 假设"台架一格都没填"、
   "候选口 = 台架两个 + 系统枚举一个"，本机真配了变量之后那几条就红了 —— 所以
   **`run_all.py` 全绿的前提是这台机器没配**。要长期配置，跑测试前先撤销，或给测试加隔离。

配置好之后：

```powershell
python tools\hwops.py list
python tools\hwops.py run --adapter tl721x-mesh-audio --steps preflight,build,verify
python tools\hwops.py run --adapter tl721x-mesh-audio --confirm-flash --allow-overwrite   # 全五步
```

## 3. 真机验收结果（本机实测通过）

```text
tl721x-mesh-audio：pass
  [OK] preflight   契约、输入、工具与台架都就绪
  [OK] build       按声明的判据通过
  [OK] flash       按声明的判据通过（过了平台的两条显式同意）
  [OK] verify      核到 project、build_id（来源：设备自报）
  [OK] debug-check 读到 1 行
```

`verify` 那句是如实的：`build_id` **没有**期望值，只证明"设备报得出来"。

## 4. 判据是怎么定出来的（都拿真实输出核过）

### 4.1 构建：`kind="log"` + 标记 + 产物

```python
success_markers=("output = __img_mesh_audio__.bin", "done!")
failure_markers=("error:", "Error 1", "No rule to make", "cannot find -l",
                 "can't link", "cygwin1.dll")
min_artifacts=1
```

两条来由，都是真机踩出来的：

- **整包是 postbuild 合并出来的**（`bin_ota.exe` 把 boot + app 合成
  `__img_mesh_audio__.bin`），所以光看 `make` 的退出码不够，要看合并标记 + 产物；
- ⚠️ **`Finished building: __mesh_audio__.bin` 不能当必需标记**：树上已是最新时 make
  不会重编那一步，这行就**不会出现**（真机验收当场抓到过一次）。
- ⚠️ **失败标记不能用裸 `error`**：链接命令行里本来就带 `error_handler.o`，
  每次都会命中。测试里拿真实日志的那两行做了回归。

### 4.2 烧录：`kind="log"` + 标记

```python
success_markers=("Download OK!", "Reset MCU ok")
failure_markers=("Download Failed!", "erase error", "Error<0x1101>",
                 "BDT GUI 还开着", "没找到 SWS 调试器", "烧录未完成")
```

⚠️ 这里**故意不写宽的 `Error<0x`**：`ac`（Activate）失败会打 `Error<0x1002>`，
而那一步是**可选**的（实测跳过它照样烧得进去）。写宽了就会把成功的烧录判成失败。

### 4.3 核验：**不跑工具**（`excluded` 里写了原因）

```python
excluded=("verify：这一路没有独立读回通道……",)
```

这块板没有像 C-SPY `--verify` 那样的字节级读回，所以不谎称做了。『烧的是不是这次编的』
由编排拿**注入的只读探针**问设备自己（`identity_expectation`）—— 那一条仍然会跑。

⚠️ 真机验收撞到过：一开始拿 `fi`（读 flash 信息）当核验步骤，结果它会把 MCU 停住、还得
复位，于是控制台口正在重新枚举，**紧接着的身份探针就打不开口了**。所以这一步不如不跑。

## 5. 已知缺口（**别当成已经做好了**）

1. **平台 §6.1 的 `INFO JSON` 查询这块板答不了**：
   实测回 `Command not found`；现在能过是因为固件里**额外**注册了一个名字就叫 `@PWINFO`
   的命令，正好接住平台那条通用查询。要真正贴合协议，固件里补一个 `INFO` 命令即可。
2. **`build_id` 的期望值不来自本次产物**：它是固件里的编译期常量
   （`PW_IDENTITY_BUILD_ID`），不是构建盖上去的戳。要按产物核，得先让**构建给固件盖章**
   （构建时把 build id 注进固件），再把 `identity_expectation.source` 接上。
3. **`symbolize` / `decode` 声明为 `unsupported` 并给了理由**：这条链没有交进地址还原入口，
   也没有字典（shell 是文本，另一路是二进制音频流）。
4. **工具链那一侧的坑不在这一路里**：工具链怎么配、哪些值是硬浮点、烧录为什么每次都要解锁
   —— 全在 SDK 仓库的 `tools/sws-flash/README.md`（11 条实测记录）。这一份只管接入契约。

## 6. 交给平台的观察

1. **工具键要求真实文件路径**（`Path.is_file()`），所以 `powershell` 这种"名字就在 PATH 里"
   的工具也得填全路径。文档里若写"默认按 PATH 找"，实际会以"工具不在"收场。
2. **台架文件逐键校验会让"只配了自己那块板"的机器变红**（见 §2 的坑 1）。
3. **环境变量会漏进测试的环境隔离**（见 §2 的坑 2）。测试要的是"这台机器什么都没配"那个
   状态，而环境变量绕过了台架文件的安装/清空。

## 7. Web 自动验证页上怎么点（编译 + 烧录）

这一路**真的能跑构建与烧录**：装上台架（§2）之后，`web_catalog` 里这条固件是
`pipeline_allowed=True`、套件是 `smoke`、并且 **`requires_flash_confirmation=True`**。

页面上的顺序：

1. 固件选 `telink-tl721x/default`，套件选 `smoke`；
2. **勾上「我确认要覆盖设备 Flash」** —— 不勾的话页面会**拒绝开始**并说明原因
   （catalog 说了这条固件会覆盖 Flash，装配也这么说，两处一致才有这一格）；
3. 点「启动」→ `precheck → build → upload → observe`（`decode`/`assert` 仍是
   `skipped`，理由留在证据里）。

行为约定（都被真机量过）：

- **没勾确认 = 不写芯片**。upload 会记成可审计的 `skipped`，然后仍按**板上现有镜像**
  跑观察与断言 —— 那是可做的验证，"没烧"这件事必须留在证据里；
- `-BuildOnly` 与烧录走同一个脚本（`tools/sws-flash/flash-sws.ps1`），所以
  **构建成功判定与 CLI 完全一致**；
- 烧录成功的判据由这一路自己给（`verify_upload`：`File download to flash at address …
  successfully` + `Download OK!`），不去找参考工具的日志行。

⚠️ 页面级编排**只管跑命令**：命令本身（三条 BDT 指令、工具链 PATH、解锁顺序）全部留在
SDK 的脚本里。这是刻意分工 —— core 不认识 `TL721X`、`wf 0 -i`、`lf 0 0`。


## 8. I2S数字链路用例

工作台启动前显式设置`PW_I2S_DATA_PORT`为所选板子的WAV数据口（不是Shell口），可设置`PW_I2S_EVIDENCE_DIR`为现有证据目录。后者未设置时，原始WAV3采集保存在系统临时目录；每轮阶段卡给出文件路径与SHA256。不要同时使用其他程序打开数据口。

嗅探并连接Shell后，在受控用例中单独选择：

- `i2s.boot_health@1`：检查本次启动的Codec主/MCU从配置、RX/TX DMA推进、MIC/SPK生产及实际WAV3样本、序号和采样索引连续性，约5秒。
- `i2s.soak_health@1`：持续2小时采集，每30秒检查音频生产和实际WAV3连续性；由操作者手动启动，不随连接自动运行。取消时停止WAV并关闭数据口。

期望R01=0FD6、R1D=201A、MCU cfg1=04/route=22。矩阵缺列、串行日志损坏属于观测ERROR，不据此声称芯片寄存器值错误；可读到明确错误值才判FAIL。两类均停止，不自动重试、复位或写寄存器修复。R00首读失败允许忽略，R01/R1D不得忽略。

每个阶段沿用平台原生证据定位。数字采集通过不等于模拟端到端通话或听感通过，没有已知音源时不以PCM非零作为必要条件。重复启动由SDK侧脚本调SWS复位，每次重新嗅探并建立独立会话；SWS复位不等于断电冷启动。自动脚本可在`POST /api/sniff`中传`ports`非空候选子集进行定向嗅探，未传时保持全量行为。


## 9. 用例归属与能力边界

| 内容 | 归属 |
| --- | --- |
| 用例执行、阶段、取消、能力校验及原生证据 | Core通用契约 |
| UART/I2S宿主用例、WAV3格式、设备命令与判据 | 本目标项目包 |
| 用例目录组合 | `telink_project_tests.py`，由`telink_target.py`装配 |
| Shell命令、驱动、固件单元测试 | 对应固件SDK |
| 工具路径、端口绑定、证据目录 | 本机配置，不提交 |
| 真机音频、日志和结果 | 运行证据，不提交 |

新增用例通常增加目标模块及无硬件测试，再登记到项目包；不要在UART模块导入I2S，不为每个用例修改服务器或前端。设备命令缺失时应增加固件能力，并同步声明用例requires。用例测试须加入`tests/run_all.py`；用例与固件分别版本化，历史结果按当时冻结定义解释。

固件身份`protocols`明确声明`mesh_audio_uart_v1`、`wav3`、`mesh_audio_i2s_master_v1`。后者仅在当前支持的板型、Codec主模式和WAV采集均启用时为1。旧固件未声明、值为0或只有UART能力时，目录显示不可运行及原因，直接调用启动接口同样拒绝。项目名和固定build_id不能代替协议能力，也不能证明物理唯一设备或精确构建版本。

| 用例 | 前置/通过证据 | 不覆盖 |
| --- | --- | --- |
| UART标准接口/回环 | 自报UART测试协议、显式对端配置，接口响应和实际字节一致 | 其他波特率、任意业务协议 |
| I2S启动数字检查 | 自报I2S检查与WAV3协议，配置、DMA和实际两路WAV3符合判据 | 实际听声、模拟输出及无线双向通话 |
| I2S数字链路长稳 | 同上，持续2小时、每次统计及实际流连续，清理完成 | 未观测到的模拟质量；不随连接自动执行 |
| 重复复位启动 | 外层脚本关联每轮独立会话，全部单轮PASS | 断电冷启动；原生跨复位运行尚未迁移 |

真实错误状态判FAIL；日志损坏、丢失或资源不可用判ERROR；跳过不算通过，不自动修复或重试覆盖异常。Console溢出标记使当前观测无效。

本阶段仍用`PW_I2S_DATA_PORT`显式配置音频口，操作者须核对与Shell属于同一块板；USB稳定身份/角色自动绑定、复位编排迁移、原始音频纳入可导出附件留待后续阶段。本次不宣称已完成这些能力。

长稳用例 `i2s.soak_health@1` 支持整数参数 `duration_seconds`（60–7200），默认 7200 秒。短周期复测传 120；沿用同一采集、周期检查和停止清理路径，执行参数随本轮记录保存。短周期通过不代表两小时通过。

UART 宿主用例启动前须设置 `PW_UART_TEST_PEER` 为连接 UART2 的独立串口对端，不能填 Shell 或 WAV 数据口。工作台进程启动时继承该环境变量，更改后需重启工作台；端口值属于本地台架配置，不写进用例源码。重新连接后先查询设备身份，确认本次会话自报 `mesh_audio_uart_v1=1`；未查询或旧固件缺少能力声明时不可执行，不绕过门禁。
