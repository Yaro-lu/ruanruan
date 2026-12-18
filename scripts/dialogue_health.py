"""Read-only WeChat delivery reconciliation. Only aggregate counters leave the reader."""
import argparse
from collections import Counter
import json
from math import ceil
from pathlib import Path
import sqlite3
import time


def reconcile(db, account, self_id, rooms, after, outgoing_after, now):
    """Run in one read transaction. Count incoming messages, never bubbles or jobs."""
    if not self_id or not rooms or not account:
        raise ValueError('Missing channel scope')
    direct, receipts, covered = {}, {}, set()
    issues = Counter()
    for seq, peer, payload, evidence, status in db.execute(
            'SELECT seq,peer,payload,evidence,status FROM incoming WHERE seq>? AND account=?', (after, account)):
        obj = json.loads(payload)
        ctx = obj.get('chatContext') or {}
        room = ctx.get('conversationId')
        if room not in rooms or obj.get('contextOnly') or ctx.get('actorId') == self_id:
            continue
        if ctx.get('kind') == 'private' or obj.get('addressed') or ctx.get('participation') == 'direct':
            direct[seq] = (peer, room, json.loads(evidence or '{}').get('observedAt'), status)
    outcomes = {}
    for seq, outcome in db.execute('SELECT seq,outcome FROM rr_requests WHERE account=? AND seq>?', (account, after)):
        if seq in direct:
            outcomes.setdefault(seq, set()).add(outcome)
    for client, status, payload, evidence, binding in db.execute("""
        SELECT o.client,o.status,o.payload,o.evidence,p.binding
        FROM outgoing o LEFT JOIN rr_parts p ON p.client=o.client
        WHERE o.rowid>? AND o.account=?""", (outgoing_after, account)):
        msg, ev = json.loads(payload), json.loads(evidence or '{}')
        bound = json.loads(binding or '{}')
        scope = bound.get('scope', {})
        context = msg.get('context') or ''
        if not isinstance(context, str) or not context.startswith('desktop:') or not context[8:].isdigit():
            continue
        seq = int(context[8:])
        related = {seq} if seq in direct else set()
        explicit = set()
        if binding:
            for source, room, peer in db.execute("""
                SELECT q.seq,q.room,q.peer FROM rr_part_requests pr JOIN rr_requests q
                ON q.id=pr.request AND q.revision=pr.revision
                WHERE pr.client=? AND pr.covered=1 AND q.account=?""", (client, account)):
                if source in direct and direct[source][:2] == (peer, room):
                    explicit.add(source)
            related.update(explicit)
        if not related:
            continue
        if status != 'sent':
            if status in ('uncertain', 'rejected'):
                issues[status] += 1
            continue
        proof, at = ev.get('database') or {}, ev.get('observedAt')
        for source in related:
            peer, room, start, _ = direct[source]
            if (msg.get('peerId') != peer or (binding and
                    (scope.get('conversationId') != room or scope.get('peer') != peer or
                     scope.get('accountId') != account or bound.get('context') != context)) or
                    (proof.get('conversationUsername') or proof.get('ownerUsername')) != room or
                    proof.get('senderUsername') != self_id or proof.get('selfUsername') != self_id or
                    not (proof.get('localId') or proof.get('serverId'))):
                issues['invalidProof'] += 1
                continue
            if type(at) is not int or type(start) is not int or not 0 < start <= at <= now:
                issues['clock'] += 1
                continue
            receipts[source] = min(receipts.get(source, at), at)
            if source in explicit:
                covered.add(source)
    missing = Counter()
    for seq, (_, _, start, status) in direct.items():
        if seq in receipts:
            continue
        marks = outcomes.get(seq, set())
        if status == 'failed' or 'failed' in marks:
            missing['failed'] += 1
        elif marks and marks <= {'quiet','stopped','withdrawn','superseded'}:
            missing['closed'] += 1
        elif type(start) is int and 0 <= now-start < 120000:
            missing['pending'] += 1
        else:
            missing['unverified'] += 1
    times = sorted(at-direct[seq][2] for seq, at in receipts.items())
    failures = {seq for seq in direct if 'failed' in outcomes.get(seq, set()) or direct[seq][3]=='failed'}
    return dict(direct=len(direct), failedInputs=len(failures), receiptsAfterFailure=len(failures & receipts.keys()),
                confirmed=len(covered), contextOnly=len(receipts)-len(covered),
                missing=dict(missing), issues=dict(issues), samples=len(times),
                **({f'p{n}Ms': times[ceil(len(times)*n/100)-1] for n in (50,95)} if len(times)>=20 else {}))


def report(root, policy, after, outgoing_after):
    cfg = json.loads((root/'bridge.json').read_text())
    rooms = {r['conversationId'] for r in policy['rules'] if r['accountId']==cfg['accountId'] and r['requests']}
    path = Path(cfg['queueDirectory'])/'channel.sqlite3'
    db = sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=2)
    try:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        return reconcile(db, cfg['accountId'], cfg['database']['selfUsername'], rooms,
                         after, outgoing_after, int(time.time()*1000))
    finally:
        db.close()


if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('root', type=Path)
    cli.add_argument('policy', type=Path)
    cli.add_argument('--after', type=int, default=0)
    cli.add_argument('--outgoing-after', type=int, default=0)
    args = cli.parse_args()
    print(json.dumps(report(args.root, json.loads(args.policy.read_text()), args.after, args.outgoing_after)))
