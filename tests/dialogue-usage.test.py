import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class DialogueUsageTest(unittest.TestCase):
    def test_layouts_missing_cache_and_compatibility(self):
        with tempfile.TemporaryDirectory() as tmp:
            def write(directory, rows):
                path = Path(tmp) / 'logs' / directory / '2026-01-01.jsonl'
                path.parent.mkdir(parents=True)
                path.write_text(''.join(json.dumps(r)+'\n' for r in rows))

            def report(*args, command='dialogue-usage.py'):
                script = Path(__file__).resolve().parents[1] / 'scripts' / command
                out = subprocess.check_output([sys.executable, script, '--end', '2026-01-01', '--all', *args],
                                              env={**os.environ, 'WCB_DATA_DIR': tmp})
                return json.loads(out)

            first = dict(at='2026-01-01T01:00:00Z', model='old', scope='private', status='completed',
                         inputTokens=100, outputTokens=7, cachedInputTokens=60)
            write('evolving-usage', [first])
            second = dict(at='2026-01-01T01:01:00Z', provider='other', model='new', scope='group',
                          layout='compact-v1', status='completed', inputTokens=200, outputTokens=8,
                          originalUserBytes=1000, userBytes=750, estimatedSectionTokens={'system': 80})
            write('dialogue-usage', [second, {**second, 'cachedInputTokens': 0}, {'bad': True}])
            all_rows = report()
            self.assertEqual(all_rows['unreadable'], 1)
            self.assertEqual(all_rows['summary']['hitPercent'], 20)
            self.assertEqual(all_rows['summary']['averageUncached'], 120)
            self.assertEqual(all_rows['summary']['cacheReports'], 2)
            new = report('--layout', 'compact-v1', '--provider', 'other', '--model', 'new')['byLayout']['compact-v1']
            self.assertEqual(new['userTextBytes']['savedPercent'], 25)
            self.assertEqual(new['estimatedMeanInputTokensBySection']['system'], 80)
            self.assertEqual(report(command='evolving-usage.py')['summary']['attempts'], 1)


    def test_memory_usage_is_separate_and_missing_counters_stay_unknown(self):
        with tempfile.TemporaryDirectory() as tmp:
            for n, state in enumerate(["completed", "stopped", "completed", "completed"]):
                folder = Path(tmp) / "jobs" / str(n)
                folder.mkdir(parents=True)
                job = dict(kind="codex" if n == 3 else "consolidate",
                           consolidation=dict(trigger="size", messages=["sensitive"], roomId="sensitive"),
                           options=dict(model="test"))
                result = dict(inputTokens=100, outputTokens=8, replyText='{"upsert":[],"state":[]}')
                if not n:
                    result["cachedInputTokens"] = 25
                (folder/"job.json").write_text(json.dumps(job))
                (folder/"status.json").write_text(json.dumps(dict(updatedAt=1770000000000, state=state,
                    result=result if state == "completed" else {})))
            app = Path(__file__).resolve().parents[1] / "scripts" / "dialogue-usage.py"
            output = subprocess.check_output([sys.executable,str(app),"--memory","--scope","group","--all"],
                env=dict(os.environ,WCB_DATA_DIR=tmp), text=True)
            self.assertNotIn("sensitive", output)
            item = json.loads(output)["byTrigger"]["size"]
            self.assertEqual(item["total"],216)
            self.assertEqual(item["cacheReports"],1)
            self.assertEqual(item["hitPercent"],25)
            self.assertEqual(item["missingUsage"],1)
            self.assertEqual(item["responses"],{"empty":2,"unknown":1})


if __name__ == '__main__':
    unittest.main()
