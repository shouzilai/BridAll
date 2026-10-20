# 问题记录（Issue Log）

> 只记**事实**：现象 → 证据 → 根因 → 解决 → 状态。
> 本仓库只记 BridAll 自身的问题；**目标设备固件/SDK 的问题记在对应 SDK 仓库**
> （例如 mesh audio SDK 的 `self_doc/issue.md`）。
> 状态：✅ 已解决 / ⚠️ 已定位未处理 / ⏸ 暂缓

## 索引

| 编号 | 日期 | 一句话 | 状态 |
|---|---|---|---|
| B-001 | 2026-10-20 | 原始串口行视图把设备回显的控制字节显示成"乱码" | ✅ |
| B-002 | 2026-10-20 | 提交被 `commit-msg` 钩子挡住（应用商店 python 占位符） | ✅ |

---

# B-001 · 行视图把控制字节显示成"乱码"

## 现象

原始串口窗口连接 COM7 后，打字再按退格，屏幕上出现一串方块/怪字符：

```
09:03:34.193  letter>>tri▯ ▯▯ ▯
```

用户期望的是**终端语义**：输入 `trial`，按一次退格显示 `tria`，按两次显示 `tri`。

## 证据

设备侧回显的原始字节（从 `observe-sessions/*/raw.bin` 直接读，不是推测）：

```
letter>>tria 08 20 08 08 20 08 08 20 08 08 20 08
```

对应固件 `release_sdk/bluetooth/subsys/shell/letter2.x/shell.c:473`：

```c
static void shellDelete(SHELL_TypeDef *shell, unsigned short length)
{
    while (length--)
        shellDisplay(shell, "\b \b");      // 一次退格 = 0x08 0x20 0x08
}
```

⇒ **字节是对的**，问题在显示层：`toLines()` 只剥 ANSI CSI（`stripAnsi`），
`0x08` 被原样塞进 DOM，浏览器画成豆腐块。

## 迭代过程（三次，前两次都不对）

| 尝试 | 做法 | 结果 |
|---|---|---|
| 1 | 映射成 Unicode 控制图形 `␈`(U+2408) | ❌ 实测 14~22px 下它本身就是个**小方框**，与豆腐块分不出 |
| 2 | 映射成箭头 `←` | ⚠️ 可见了，但用户要的是"退格真的删掉一个字符" |
| 3 | **终端语义**：消费掉退格 | ✅ 符合预期 |

## 最终实现

`tools/webconsole/static/app.js`：

| 位置 | 作用 |
|---|---|
| `app.js:974` `applyBackspaces(text, base)` | 遇 `0x08`/`0x7F` 就 `pop()` 前一个字符；`base` 用于承接**跨 chunk** 的退格 |
| `app.js:1009` `toLines()` | `applyBackspaces(stripAnsi(text))` —— 整行进模型前的统一入口 |
| `app.js:1168` `continueLine()` | `applyBackspaces(text, source.lines[last])` —— 半行续传时从已累积内容往前删 |
| `app.js:995` `visibleControls()` / `app.js:1695` | 兜底：剩余控制字节（TAB 除外）显示成 `·`，不再出现方块 |

`visibleControls` 是**长度不变**的逐码元替换，所以搜索命中区间 `ranges` 仍对得上；
`applyBackspaces` 在**模型之前**执行，所以行文本、搜索、复制看到的是"退格后"的内容。

## 验证

```
toLines("letter>>trial" + "\b \b")        → "letter>>tria"
toLines("letter>>trial" + "\b \b\b \b")   → "letter>>tri"
toLines("abc\x7f")                        → "ab"        // DEL 同样按退格
toLines("a\tb")                           → "a\tb"      // TAB 不动
```

真实页面注入原始回显 `letter>>trial\b \b\b \b` → 显示 `letter>>tri`，无多余字符。

## 副作用（已接受）

行视图的搜索/复制看到的是退格后的文本（和终端一致）；`raw.bin` 里的原始字节一字未动，
要追原始字节看 `raw.bin` 或切「终端视图」。

## 提交

`a36f648  fix(webconsole): 原始串口的行视图按终端语义处理退格`

---

# B-002 · 提交被 `commit-msg` 钩子挡住

## 现象

`git commit` 一律失败，只能用 `--no-verify`。

## 证据

```
$ sh -c 'command -v python'
/c/Users/E/AppData/Local/Microsoft/WindowsApps/python

$ sh .githooks/commit-msg <合法信息>
EXIT=49
```

`%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe` 是**应用商店的占位符**，
不执行任何代码，直接非零退出 —— 于是钩子失败、提交被拒。

## 根因

`.githooks/commit-msg` 里写的是**裸 `python`**：

```sh
exec python "$(git rev-parse --show-toplevel)/tools/check_commit_message.py" "$1"
```

Windows 上 Git 的 `sh` 会先命中应用商店占位符；仓库自带的 `.venv` 反而没被用到。

## 解决

钩子改为按顺序探测、**每个都先验证能真跑**（`-c pass`）：

```
.venv/Scripts/python.exe  →  .venv/bin/python  →  python3  →  python
```

都不可用时**打印警告并放行**（不再让"缺 python"阻塞整个仓库）。
另外补了可执行位 `100644 → 100755`（Linux/CI 上才会真正执行）。

顺手修掉每次提交都冒出来的噪音：`tools/check_commit_message.py` 的 docstring 里
`tools\check_commit_message.py` 触发了 `SyntaxWarning: "\c"`，改成 raw string。

## 验证

```
合法信息 → PASS / EXIT=0
非法信息 → FAIL（说明原因）/ EXIT=1
tests/test_commit_messages.py → 9 项全通过
两笔提交均**走钩子**成功（没有用 --no-verify）
```

## 提交

`876b169  fix(git): 提交信息钩子改用仓库虚拟环境的 python`
