# 接入第三个参考目标时的 7 处摩擦：工具键、台架校验、测试隔离与 verify 语义

## 背景

给一块 Telink TL721X mesh-audio 板子接了第三个参考适配（`targets/telink_target.py` +
契约测试 + 登记）。做完之后：

- `python tests\run_all.py` → 10/10 项通过（跳过真浏览器 E2E：本机没有 node）；
- `python tools\hwops.py check` → 通过；
- `python tools\hwops.py opensource-audit --scope all` → 无本机事实；
- 真机 `hwops.py run --adapter <id> --confirm-flash --allow-overwrite`
  → preflight / build / flash / verify / debug-check 全 OK。

下面 7 处是**接入过程中真实挡住过我的地方**，每条都带复现步骤与证据（文件:行）。

---

## 1. 工具键要的是「真实文件路径」，而文档写的是「默认按 PATH 找」

**证据**

- `tools/webconsole/hwops_runner.py:131`：判存在性用的是 `Path(str(path)).is_file()`；
- `targets/stm32_target.py:25`：表格里写「`make` 的完整路径（**默认按 PATH 找**）」。

**复现**：台架里把 `powershell` 填成裸名字 `powershell`（它确实在 PATH 里），
`hwops.py run ... --steps preflight` 报：

```text
[   FAIL] preflight   工具 powershell 不在：powershell · 工具不可用
```

**影响**：照文档填的人会拿到一句看不出原因的报错；连 `powershell.exe` 这种"名字必在 PATH"的
工具也必须填全路径。

**建议**：`exists()` 对裸名字走一次 `shutil.which()`；或把文档改成"必须给完整路径"。

---

## 2. 台架文件逐键校验，会惩罚「只适配了自己那块板」的机器

**证据 / 复现**：按 `adapter-guide.md` §3 的指引把 `bench.example.json` 抄成 `bench.local.json`，
**只填这一路**的键，于是普通 `python tools\hwops.py check` 变红，逐条报：

```text
- stm32f103-baremetal：台架键 iar_build 这一趟没配上 ⇒ `preflight` 会以「台架未配置」拒绝开始
- stm32f103-baremetal：台架键 cspybat …（还有 make / 工程根 / 端口）
- esp32-generic-fw：台架键 pio …
```

**影响**：文档推荐的配置方式一用，就让 `check`（进而 `run_all.py`）变红。而这台机器**本来就没有**
IAR 与 PlatformIO —— 说它"没配上"没有行动价值，只是噪音。

**建议**：`check` 只对**这次点名的目标**逐键校验；其余按仓库自己已经区分的 `unjudged`
（"这一项没判"）记为没判，而不是 `problems`（"判了而且不过"）。

---

## 3. 环境变量绕过台架隔离，污染平台自己的测试

**证据 / 复现**：把这一路的四个值设成 `PW_TELINK_*` 之后，`tests/test_web_acceptance.py`
**15 条断言变红**，例如：

```text
FAIL 台架一格都没填：['', '', '<一个真实口>']
FAIL 候选口 = 台架两个 + 系统枚举一个（合并去重）：[…, '<一个真实口>', …]
FAIL 嗅探只碰候选口：[…, '<一个真实口>', '<一个真实口>', …]
```

**根因**：那几条断言测的是"这台机器什么都没配"，但测试只安装/清空了**台架文件**，
没管环境变量；取值梯子的第二级（环境变量）于是漏了进来。

**影响**：**一台按文档配好的机器跑不了自己的测试**。于是"接完硬件就配好本机"和"套件全绿"
变成了二选一 —— 我最后只能把配置撤销。

**建议**：测试在装配前把相关 `PW_*` 环境变量一并摘掉；或台架层提供"封闭"模式
（忽略环境变量，只用显式安装的台架）。

> 备注：**这条本机已经按上面的思路修好了** —— 台架层本来就留了口子
> （`install_from(environ=...)`，注释写着"测试要固定一份环境时就传进来"），
> `tests/test_web_acceptance.py` 里四处装台架的地方都补上了 `environ={}`。
> 修完之后"配好本机台架"与"套件全绿"就不再是二选一了。上游若要采纳，改动很小。

---

## 4. `verify` 步骤没有「只核身份、不跑工具」的表达方式

**证据**

- `hwops_runner.py:_verify_step` 明确允许 `declaration.step("verify") is None` ——
  那时它直接拿注入的只读探针核身份；
- 但 `hwops_contract.py:535` 要求**声明了**的步骤必须带 `args` 或 `prepared=True`。

**影响**：对"没有独立读回通道、只能问设备自己"的板子（串口板大多如此），唯一写法是把
`verify` 写进 `excluded` —— 而 `excluded` 的语义是"**不**覆盖这一步"，与事实（核验照做）相反。
读声明的人会以为这一路没核验。

**建议**：允许一种显式的"无工具核验"（例如 `verify` 允许 `args=()` 加一个 `probe_only=True`）；
或者至少在文档里把「这种情况就写 `excluded`」讲明。

**附带一条经验**（对文档有用）：核验步骤**别去碰设备状态**。我一开始拿"读 flash 信息 +
复位"当核验，结果 MCU 被停住、复位又让 USB 重新枚举，**紧接着的身份探针就打不开口了**
（报 `FileNotFoundError`，看着像"口被占了"——其实是空窗期）。

---

## 5. 加第三个参考目标要改 4 处核心文件，而文档只点了 3 处

**证据**：`docs/adapter-guide.md` §5 列了 3 处，实际还需要：

- `tools/webconsole/server.py` 的 `build_live_assembly()` —— 它自己写死了模块元组
  `for module in (stm32_target, esp32_target)`；
- `tests/test_web_acceptance.py` 里的金丝雀 `check("台架一格都没填", ports == ["", ""])` ——
  多一条链就红，必须改成 3 个空串。

**影响**：照文档做完，Web 控制台看不到这一路，而且套件会红。

**建议**（两处小改即可变成"只改一处"）：

- `build_live_assembly` 的目标清单改为从 `bench_setup.hwops_target_modules()` 来；
- 金丝雀改成按装配数断言，而不是写死 2。

**备注**：上游前两次提交（`feat: add a STM32 reference adapter` /
`feat: add an ESP32 reference adapter`）**没有**触及这些文件 —— 因为平台最初就是按
"两个参考目标"写的（`bench_setup` 的注释里就写着"本仓库**真的**认领两个参考目标"）。
所以这是"第三个"才会暴露的问题。

---

## 6. §6.1 说身份查询是 `INFO JSON`，可两个参考适配都拿 `@PWINFO` 当查询

**证据**

- `tools/webconsole/identity.py:22`：注释写「需求 §6.1 定死的两个字符串：**查询是 `INFO JSON`**，
  回应以 `@PWINFO ` 开头」，`IDENTITY_QUERY_TEXT = "INFO JSON"`；
- `targets/stm32_target.py:459` 与 `targets/esp32_target.py:355`：
  `web_facts(identity_query="@PWINFO")` —— 把**回应前缀**当成了查询。

**影响**：接新板的人无法判断"固件到底该实现哪条命令"。实测这块板答 `@PWINFO`、
答不了 `INFO JSON`（回 `Command not found`），于是我只能声明 `identity_query="@PWINFO"`，
并在声明里留一条"已知缺口"。

**建议**：明确哪一个是规范；若 `@PWINFO` 已是事实标准，就把 §6.1 的注释与 `IDENTITY_QUERY_TEXT`
一起改掉，免得下一个人照注释实现固件。

---

## 7. 共用判据把「设备自称的项目名」写死成 `<target_id>-demo`

**证据**：`tests/target_contract_harness.py:431`

```python
check_normal_path(reporter, primary, root,
                  device_identity={"project": f"{primary.target_id}-demo", "build_id": "0"})
```

**影响**：真实板子的固件往往自报自己的项目名（这块板报 `mesh-audio`）。为了过这条，只能：

- 改声明的期望值去迁就夹具 —— 那等于**把假话写进契约**；或者
- 不用 `standard_suite`，把同一批公共判据自己重拼一遍（我选了这条，并在测试里写明原因）。

于是"共用判据"就名存实亡 —— 而它本来是为了防止各目标各写一套。

**建议**：`standard_suite` 优先取 `declaration.identity_expectation.values` 里的项目名，
取不到再退回 `<target_id>-demo`。

---

## 8. 页面的「运行」入口对真实硬件不可用，只有演示链能跑流水线

**证据 / 复现**

- `tools/webconsole/server.py` 的 `build_live_assembly()` 把三条参考观察链都建成 `suites=()`，
  注释写着「这一路没有套件（只读观察）」；
- 于是 `POST /api/run`（页面上那个「运行」）对它们一律拒：
  `{"error": "套件 '' 不属于目标/固件组合；可用的是 ()", "status": 400}`；
- 而演示模式那条假链是 `suites: ["demo"]` —— **唯一**能在页面上真正跑起来的。

**影响**：刚接好真实硬件的人，第一件事就是在页面上点「运行」，得到的是一句看不出所以然的 400；
反倒是假数据那条点得通、还带套件。这会把人往"演示模式才是正规路径"上带（本机真发生过一次）。

**建议**：要么给观察链一个**显式的运行入口**（哪怕只是「问身份 + 采集 N 秒」），
要么在按钮旁边直接写清「这一路是只读观察；构建/烧录走 `python tools\hwops.py run`」，
而不是让人撞一句 400 再回来问。

---

## 附：这次接入还给工具链那一侧补了一条

烧录脚本复位之后**等控制台口重新枚举完再退出**（上限 15 秒）。不做的话，紧接着读口的调用方
必然撞上那个空窗（见第 4 条附带的那段）。这条属于目标侧工具链，不属于本仓库，
但值得写进适配指南的"接入清单"里：**任何会复位设备的步骤，都要考虑它把通信口打断了多久**。
