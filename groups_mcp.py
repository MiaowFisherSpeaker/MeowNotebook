"""群聊里 Claude 用的只读记录工具(MCP,标准输入输出),由 groups.py 按次启动。

只是个转发:真正的读取和范围限制都在网站进程里,凭一次性令牌(环境变量 CCNB_REC)。
参数 hook:Claude 的 PreToolUse 钩子——这次发言读过记录之后就不许再打开网页,免得网页里的恶意指令诱导它把内容带出去。
"""
import json
import os
import sys
import urllib.request

PORT, TOKEN = os.environ.get("CCNB_REC", ":").split(":", 1)
TOOLS = [
    {"name": "list_records", "description": "列出能看的记录。kind: sessions 会话 / stars 收藏 / notes 整理版笔记 / summaries 总结 / groups 群聊。",
     "inputSchema": {"type": "object", "properties": {"kind": {"type": "string", "enum": ["sessions", "stars", "notes", "summaries", "groups"]},
                                                      "start": {"type": "integer"}}, "required": ["kind"]}},
    {"name": "search_records", "description": "在会话、收藏、笔记、群聊里搜索,多个词用空格分开(同一段里都要出现)。",
     "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}},
    {"name": "read_record", "description": "读一条记录的正文。id 用列表或搜索结果里的;太长会分页,用 start 接着读(会话的 start 是第几轮,其余是第几个字)。",
     "inputSchema": {"type": "object", "properties": {"kind": {"type": "string", "enum": ["sessions", "stars", "notes", "summaries", "groups"]},
                                                      "id": {"type": "string"}, "start": {"type": "integer"}}, "required": ["kind", "id"]}},
]


def ask(op, args):
    host = f"127.0.0.1:{PORT}"
    req = urllib.request.Request(f"http://{host}/api/groups/rec", json.dumps({"token": TOKEN, "op": op, "args": args}).encode(),
                                 {"Content-Type": "application/json", "Origin": f"http://{host}"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=90) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        return json.load(e)


def hook():
    try:
        bad = ask("tainted", {}).get("tainted", True)
    except Exception:  # noqa: BLE001  问不到就当读过
        bad = True
    if bad:
        print("这次发言已经读过群主的记录,不能再打开网页。要看网页就留到下一次发言,或请 Codex 看。", file=sys.stderr)
        sys.exit(2)


def main():
    for line in sys.stdin:
        try:
            m = json.loads(line)
        except ValueError:
            continue
        i, k, p = m.get("id"), m.get("method"), m.get("params") or {}
        if i is None:
            continue
        if k == "initialize":
            r = {"protocolVersion": p.get("protocolVersion"), "capabilities": {"tools": {}}, "serverInfo": {"name": "meow", "version": "1"}}
        elif k == "tools/list":
            r = {"tools": TOOLS}
        elif k == "tools/call":
            try:
                a = ask(p.get("name"), p.get("arguments") or {})
                r = {"content": [{"type": "text", "text": a.get("text") or a.get("error") or "没有内容"}], "isError": "error" in a}
            except Exception as e:  # noqa: BLE001
                r = {"content": [{"type": "text", "text": f"读不到:{e}"}], "isError": True}
        else:
            r = {}
        print(json.dumps({"jsonrpc": "2.0", "id": i, "result": r}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    hook() if sys.argv[1:] == ["hook"] else main()
