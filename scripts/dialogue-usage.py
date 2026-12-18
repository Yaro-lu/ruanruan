#!/usr/bin/env python3
"""Summarize dialogue drafts or background memory extraction attempts. All dates are in Asia/Shanghai."""
import argparse
from collections import Counter
from datetime import date, datetime
import json
import os
from pathlib import Path
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")
ROOT = Path(os.environ.get("WCB_DATA_DIR", Path.home()/".wechat-codex-desktop/app"))


def summarize(rows):
    known = [r for r in rows if r.get("inputTokens") is not None and r.get("outputTokens") is not None]
    cached = [r for r in known if r.get("cachedInputTokens") is not None]
    reasoning = [r for r in known if r.get("reasoningOutputTokens") is not None]
    incoming = sum(r["inputTokens"] for r in known)
    outgoing = sum(r["outputTokens"] for r in known)
    hits = sum(r["cachedInputTokens"] for r in cached)
    measured = sum(r["inputTokens"] for r in cached)
    return dict(attempts=len(rows), status=dict(Counter(r["status"] for r in rows)),
                averageInput=round(incoming/len(known), 1) if known else None,
                averageUncached=round((measured-hits)/len(cached), 1) if cached else None,
                missingUsage=len(rows)-len(known), input=incoming, output=outgoing,
                total=incoming+outgoing, averageTotal=round((incoming+outgoing)/len(known), 1) if known else None,
                cacheReports=len(cached), cached=hits if cached else None,
                uncached=measured-hits if cached else None,
                hitPercent=round(100*hits/measured, 2) if measured else None,
                reasoningReports=len(reasoning),
                reasoning=sum(r["reasoningOutputTokens"] for r in reasoning) if reasoning else None)


def layout_summary(rows):
    result = summarize(rows)
    sized = [r for r in rows if 'userBytes' in r and 'originalUserBytes' in r]
    if sized:
        before = sum(r['originalUserBytes'] for r in sized)
        after = sum(r['userBytes'] for r in sized)
        result['userTextBytes'] = dict(samples=len(sized), before=before, after=after,
                                      savedPercent=round(100*(before-after)/before, 2) if before else None)
    split = [r['estimatedSectionTokens'] for r in rows if r.get('estimatedSectionTokens')]
    if split:
        result['estimatedSectionSamples'] = len(split)
        result['estimatedMeanInputTokensBySection'] = {
            k:round(sum(s.get(k,0) for s in split)/len(split),1) for k in sorted(set().union(*split))}
    return result


def memory_report(start, end, args):
    # One saved job per attempt, even if a watcher was restarted. Never export
    # message bodies, account identifiers, quoted evidence or response content.
    rows, unreadable = [], 0
    for path in (ROOT / "jobs").glob("*/job.json"):
        try:
            job = json.loads(path.read_bytes())
            if job.get("kind") != "consolidate":
                continue
            status = json.loads(path.with_name("status.json").read_bytes())
            if status["state"] in ("pending", "running"):
                continue
            at = status["updatedAt"]
            if not start <= datetime.fromtimestamp(at / 1000, TZ).date() <= end:
                continue
            batch = job["consolidation"]
            result = status.get("result") or {}
            options = job.get("options") or {}
            provider = result.get("llmProvider") or options.get("llmProvider") or "codex"
            model = result.get("providerModel") or options.get("model")
            scope = "group" if batch.get("roomId") or (batch.get("person") or {}).get("audience", "").endswith("@chatroom") else "private"
            if (args.scope and args.scope != scope) or (args.provider and args.provider != provider) or (args.model and args.model != model):
                continue
            reason = batch.get("trigger") or next((k for k in ("summary", "retry", "backfill") if k in batch), "normal")
            row = {k:result.get(k) for k in ("inputTokens", "outputTokens", "cachedInputTokens", "reasoningOutputTokens")}
            row.update(at=at, status=status["state"], model=f"{provider}/{model or 'unknown'}", scope=scope,
                       trigger=reason, messages=len(batch["messages"]), response="unknown")
            if status["state"] == "completed":
                try:
                    raw = result.get("replyText", "").strip()
                    if raw.startswith(("```json", "```\n")) and raw.endswith("```"):
                        raw = raw.partition("\n")[2][:-3]
                    payload = json.loads(raw)
                    keys = ["summaries"] if reason == "summary" else ["state", "upsert"]
                    if isinstance(payload, dict) and all(isinstance(payload.get(k), list) for k in keys) and isinstance(payload.get("events", []), list):
                        row["response"] = "nonempty" if any(payload.get(k) for k in keys + ["events"]) else "empty"
                except (ValueError, AttributeError):
                    pass
            rows.append(row)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
            unreadable += 1
    rows.sort(key=lambda row:row["at"])
    if args.last:
        rows = rows[-args.last:]

    def aggregate(items):
        return dict(**summarize(items), messages=sum(r["messages"] for r in items),
                    responses=dict(Counter(r["response"] for r in items)))

    def groups(key):
        return {v:aggregate([r for r in rows if r[key] == v]) for v in sorted({r[key] for r in rows})}
    return dict(start=str(start), end=str(end), unreadable=unreadable, summary=aggregate(rows),
                byModel=groups("model"), byTrigger=groups("trigger"), byScope=groups("scope"))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--start",type=date.fromisoformat)
    p.add_argument("--end",type=date.fromisoformat)
    p.add_argument("--all",action="store_true")
    p.add_argument("--last",type=int)
    p.add_argument("--scope",choices=("private","group"))
    p.add_argument("--provider")
    p.add_argument("--model")
    p.add_argument("--layout", help="filter by prompt layout, e.g. legacy or compact-v1")
    p.add_argument("--memory", action="store_true", help="report consolidation jobs instead of dialogue drafts")
    args = p.parse_args()
    end = args.end or datetime.now(TZ).date()
    start = args.start or (date.min if args.all or args.last else end)
    if start>end or (args.last is not None and args.last<1):
        p.error("invalid range")
    rows, unreadable = [], 0
    if args.memory:
        if args.layout:
            p.error("--layout only applies to dialogue drafts")
        print(json.dumps(memory_report(start, end, args), ensure_ascii=False, indent=2))
        return
    logs = ROOT/"logs"
    for path in sorted(f for d in ("dialogue-usage","evolving-usage")
                       for f in (logs/d).glob("????-??-??.jsonl")):
        if not start.isoformat() <= path.stem <= end.isoformat():
            continue
        with path.open() as f:
            for line in f:
                try:
                    row = json.loads(line)
                    if not isinstance(row, dict) or not all(isinstance(row.get(k),str) for k in ("at","scope","status")):
                        raise ValueError()
                    if path.parent.name == "evolving-usage":
                        row.setdefault("provider","ark")
                    if args.provider and row.get("provider") != args.provider:
                        continue
                    if args.model and row.get("model") != args.model:
                        continue
                    if args.layout and row.get('layout','legacy') != args.layout:
                        continue
                    if not args.scope or row["scope"] == args.scope:
                        rows.append(row)
                except (ValueError, KeyError, TypeError):
                    unreadable += 1
    rows.sort(key=lambda r:r["at"])
    if args.last:
        rows = rows[-args.last:]
    def key(r):
        return f"{r.get('provider','unknown')}/{r.get('model') or 'unknown'}"
    print(json.dumps(dict(start=str(start),end=str(end),unreadable=unreadable,summary=summarize(rows),
                          byModel={k:summarize([r for r in rows if key(r)==k])
                                   for k in sorted({key(r) for r in rows})},
                          byLayout={k:layout_summary([r for r in rows if r.get('layout','legacy')==k])
                                    for k in sorted({r.get('layout','legacy') for r in rows})},
                          byScope={s:summarize([r for r in rows if r["scope"]==s])
                                   for s in ("private","group") if any(r["scope"]==s for r in rows)}),
                     ensure_ascii=False,indent=2))


if __name__ == "__main__":
    main()
