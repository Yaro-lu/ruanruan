#!/usr/bin/env python3
"""Summarize dialogue draft attempts. All dates are in Asia/Shanghai."""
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
    args = p.parse_args()
    end = args.end or datetime.now(TZ).date()
    start = args.start or (date.min if args.all or args.last else end)
    if start>end or (args.last is not None and args.last<1):
        p.error("invalid range")
    rows, unreadable = [], 0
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
