# Sokel Plugin SDK — Python

[简体中文](README.zh-CN.md)

Write [Sokel](https://github.com/sokel-dev) plugins in Python. The contract lives in a
language-neutral `manifest.yml`; `sokel-gen` turns it into pydantic models and typed registration
functions, and the SDK handles registration, transport, credentials, files, heartbeats and
reconnects.

```python
async def issues_list(ctx: Ctx, in_: IssuesListIn) -> IssuesListOut:
    issues = await client.list_issues(in_.project, in_.state)
    return IssuesListOut(issues=issues, count=len(issues))

on_issues_list(p, issues_list)
```

A typo in `in_.project` is a red squiggle in your editor, not a failed call in production — there is
no `dict["key"]` anywhere in your code.

## Install

```bash
pip install sokel-plugin-sdk
go install github.com/sokel-dev/sokel-plugin-sdk/cmd/sokel-gen@latest   # the generator
```

`sokel-gen` is a single binary (written in Go) used **only at generation time**; running a plugin
does not need it.

## Four steps

```bash
sokel-gen init -lang python ./my-plugin
cd my-plugin
pip install -r requirements.txt
sokel-gen generate .     # manifest.yml → sokel_gen.py
python main.py
```

1. **Declare** — `manifest.yml`: operations, events, credentials, authentication. Format:
   [docs/manifest.md](../docs/manifest.md), or run `sokel-gen docs`.
2. **Generate** — `sokel-gen generate .` writes `sokel_gen.py`: an `XxxIn` / `XxxOut` model pair and
   an `on_xxx(p, fn)` per operation; a payload model and a `trigger_xxx(ctx, event_id, payload)` per
   event.
3. **Implement** — handler signatures are fully concrete. `async def` or a plain function, both work.
4. **Connect** — `asyncio.run(p.run())`. A plugin **dials out**: no inbound port, no public IP, no
   firewall hole.

## What you can do

See [direct file uploads](../README.md#direct-file-uploads) for the optional storage transport used by both upload methods.

| Task | How |
|---|---|
| Read credentials | `credential(ctx)` → the generated `Credential` model |
| Read an input file's bytes | `await ctx.fetch(in_.file)` |
| Produce a file | `await ctx.upload(name, mime, data)`, or `await ctx.upload_file(path)` for large files |
| Stream output | `out.text(...)` frame by frame for humans, `out.vars(Out(...))` for downstream nodes |
| Push an event | `await trigger_message(ctx, event_id, MessageEvent(...))` |
| Long-running event source | `p.register_source(id, label, fn)`; loop while `not ctx.stopping.is_set()` |
| Handle a platform-relayed webhook | `p.register_webhook(fn)`, return `ok()` / `text(401, "...")` |
| Collaborative authentication | `p.register_auth(start=…, poll=…, submit=…)` |
| Refresh a session credential | `await ctx.update_credential({"session": "…"})` |
| Report runtime state | `ctx.report_status("auth_required", "…")` |

`upload_file(path)` streams from disk: memory stays at one chunk (1 MiB) regardless of file size.
Anything above a few hundred megabytes should use it — `upload(bytes)` reads the whole file into
memory first, and the symptom of that is a container mysteriously killed by the OOM reaper.

## Configuration

The SDK reads `SOKEL_`-prefixed environment variables:

| Variable | Required | Meaning |
|---|---|---|
| `SOKEL_ENDPOINT` | yes | `nats://broker:4222`, or an `https://` platform URL to discover the broker from |
| `SOKEL_BROKER_NETWORK` | no | Empty / `public`: use the advertised broker; `internal`: require the platform's `nats.internal_url` |
| `SOKEL_TOKEN` | yes | Access-group token (`skp_…`) identifying plugin + workspace |
| `SOKEL_NATS_TOKEN` | no | Broker-level auth |
| `SOKEL_NATS_CA` | no | Custom CA bundle for `tls://` brokers |
| `SOKEL_INSTANCE_ID` | no | Pin a replica identity (otherwise derived from the token and cached on disk) |
| `SOKEL_REGION` | no | Region label for the replica |

Credentials are never stored by the plugin: the platform injects the resolved fields with each call.

For a replica in the platform's Kubernetes cluster, set `SOKEL_BROKER_NETWORK=internal` and keep
`SOKEL_ENDPOINT` pointing to the platform's HTTP URL. The platform supplies a private address of the
same broker together with the existing group credentials, CA and inbox prefix. The internal address
must be one `nats://` or `tls://` host, optionally with a port; credentials, paths and server lists
are rejected. A missing or invalid internal address stops startup instead of falling back to public.
Internal mode ignores NATS `connect_urls` updates, so reconnects stay on the private address.
External replicas leave this variable empty or use `public`. Internal mode requires HTTP discovery;
the legacy direct NATS endpoint does not supply `internal_url`.

### Connection recovery

Registration renewals use the existing NATS connection about every 20 seconds and wait up to
8 seconds for a reply. Transport PINGs run every 10 seconds with at most two outstanding PINGs.
The native NATS client reconnects on socket errors or missing PONGs and restores subscriptions;
a platform reply timeout alone keeps the connection intact. Heartbeat errors include connection
state and elapsed time. Upgrade the SDK dependency and rebuild the plugin image to apply these defaults.

## Example

[`examples/kitchen-sink`](../examples/kitchen-sink) covers every shape — each field type, files,
streaming, events, webhooks, collaborative auth — and the Python and Node implementations share one
declaration.

```bash
cd examples/kitchen-sink/python
pip install -r requirements.txt
SOKEL_ENDPOINT=nats://localhost:4222 SOKEL_TOKEN=skp_xxx python main.py
```

## Developing this SDK

```bash
uv venv && uv pip install -e '.[dev]'
python -m pytest -q
```

The internal-network adapter uses nats-py's private `_process_info` hook because the library has no
public switch to disable discovered servers. Keep the initial/updated INFO and real TCP reconnect
tests when updating that dependency; public connections use the unmodified client. The adapter
preserves both the synchronous hook in nats-py 2.6 and the asynchronous hook in 2.16.

## License

Apache-2.0.
