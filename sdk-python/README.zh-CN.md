# Sokel Plugin SDK — Python

用 Python 写 [Sokel](https://github.com/sokel-dev) 插件。契约写在 `manifest.yml` 里（语言中立），
`sokel-gen` 把它生成成 pydantic 模型与类型化的注册口；SDK 负责注册、传输、凭证、文件、心跳与重连。

```python
async def issues_list(ctx: Ctx, in_: IssuesListIn) -> IssuesListOut:
    issues = await client.list_issues(in_.project, in_.state)
    return IssuesListOut(issues=issues, count=len(issues))

on_issues_list(p, issues_list)
```

`in_.project` 拼错是 IDE 里的红线，不是线上的一次失败调用——代码里没有任何 `dict["key"]`。

## 装

```bash
pip install sokel-plugin-sdk
go install github.com/sokel-dev/sokel-plugin-sdk/cmd/sokel-gen@latest   # 生成器
```

`sokel-gen` 是个单文件二进制（Go 写的），只在**生成时**用到；跑插件时不需要它。

## 四步

```bash
sokel-gen init -lang python ./my-plugin
cd my-plugin
pip install -r requirements.txt
sokel-gen generate .     # manifest.yml → sokel_gen.py
python main.py
```

1. **声明** —— `manifest.yml`：操作、事件、凭证、认证方式。格式见 [docs/manifest.md](../docs/manifest.md)。
2. **生成** —— `sokel-gen generate .` 产出 `sokel_gen.py`：每个操作一对 `XxxIn` / `XxxOut` 模型
   和一个 `on_xxx(p, fn)`；每个事件一个 payload 模型和一个 `trigger_xxx(ctx, event_id, payload)`。
3. **实现** —— handler 签名完全具体，可以是 `async def` 也可以是普通函数。
4. **连接** —— `asyncio.run(p.run())`。插件**出站**连平台：无入站端口、无公网 IP、无防火墙洞。

## 能力一览

两个上传方法均可使用平台的[文件直传](../README.zh-CN.md#文件直传)。

| 要做的事 | 怎么写 |
|---|---|
| 读凭证 | `credential(ctx)` → 生成的 `Credential` 模型 |
| 取入参文件的字节 | `await ctx.fetch(in_.file)` |
| 产出文件 | `await ctx.upload(name, mime, data)` → 放进出参 |
| 流式产出 | `out.text(...)` 逐帧给人看，`out.vars(Out(...))` 给下游 |
| 推事件 | `await trigger_message(ctx, event_id, MessageEvent(...))` |
| 常驻事件源 | `p.register_source(id, label, fn)`，循环里判 `ctx.stopping.is_set()` |
| 平台代收 webhook | `p.register_webhook(fn)`，返回 `ok()` / `text(401, "...")` |
| 协作式认证 | `p.register_auth(start=…, poll=…, submit=…)` |
| 会话型凭证刷新 | `await ctx.update_credential({"session": "…"})` |
| 自报运行态 | `ctx.report_status("auth_required", "…")` |

## 配置

SDK 读 `SOKEL_` 前缀的环境变量：

| 变量 | 必填 | 含义 |
|---|---|---|
| `SOKEL_ENDPOINT` | 是 | `nats://broker:4222`，或 `https://` 平台地址（经 `/connect-info` 发现 broker） |
| `SOKEL_TOKEN` | 是 | 接入组 token（`skp_…`），平台据此认「插件 + 工作空间」 |
| `SOKEL_NATS_TOKEN` | 否 | broker 的传输层鉴权 |
| `SOKEL_NATS_CA` | 否 | `tls://` broker 的自定义 CA |
| `SOKEL_INSTANCE_ID` | 否 | 固定副本身份（默认按 token 指纹落盘复用） |
| `SOKEL_BROKER_NETWORK` | 否 | 空 / `public` 使用原广告地址；`internal` 必须使用平台返回的 `nats.internal_url` |
| `SOKEL_REGION` | 否 | 副本的地域标注 |

凭证从不由插件存储：平台随每次调用把解析后的字段下发下来。

与平台同 Kubernetes 集群的副本设 `SOKEL_BROKER_NETWORK=internal`，`SOKEL_ENDPOINT` 继续填平台
HTTP 地址。SDK 使用同一 broker 的内网地址，并保留平台下发的组凭据、CA 和 inbox 前缀。
内网地址必须是单个 `nats://` 或 `tls://` 主机，可带端口，不能带账号、路径或地址列表。
缺少或写错 `internal_url` 会明确报错，绝不回退公网；NATS 的 `connect_urls` 自动发现也会关闭，
保证重连仍走内网。外部副本留空或设 `public`。内网模式需要 HTTP 协商，旧式 NATS 直连地址没有
`internal_url`，不能用于此模式。

### 连接恢复

注册续约通过已有的 NATS 长连接每约 20 秒发送一次，最多等待回复 8 秒。底层每 10 秒发送一次
PING，最多允许两个 PING 尚未收到回复。NATS 客户端遇到 socket 错误或收不到 PONG 时会重连
并恢复订阅；单次平台回复超时会保留连接。心跳错误日志包含连接状态和耗时。
更新 SDK 依赖并重建插件镜像后，这些默认值才会对已部署插件生效。

## 例子

[`examples/kitchen-sink`](../examples/kitchen-sink) 覆盖了全部形态——每种字段、文件、流式、
事件、webhook、协作式认证各一份，Python 与 Node 实现的是同一份声明。

```bash
cd examples/kitchen-sink/python
pip install -r requirements.txt
SOKEL_ENDPOINT=nats://localhost:4222 SOKEL_TOKEN=skp_xxx python main.py
```

## 开发本 SDK

```bash
uv venv && uv pip install -e '.[dev]'
python -m pytest -q
```

内网适配器使用 nats-py 的私有 `_process_info` 钩子，因为该库没有关闭服务器自动发现的公开开关。
升级依赖时须保留首次 INFO、异步 INFO 与真实 TCP 重连测试；公网模式继续使用原始客户端。
适配器同时兼容 nats-py 2.6 的同步钩子和 2.16 的异步钩子。

## License

Apache-2.0.
