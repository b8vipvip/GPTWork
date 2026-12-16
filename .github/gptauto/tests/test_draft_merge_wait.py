import json
import tempfile
import unittest
from pathlib import Path

from gptauto.executor import next_action
from gptauto.model import Task
from gptauto.observer import capture

ROOT = Path(__file__).resolve().parents[2]
HEAD = "c" * 40


class DraftMergeWaitTest(unittest.TestCase):
    def observe(self, root, draft, ci="success", event="workflow_run"):
        values = dict(repo="example/example", event=event, default_branch="main",
                      branch="fix/example", head_sha=HEAD, current_pr_head_sha=HEAD,
                      pr_number="12", pr_title="Reliability test", pr_state="open",
                      pr_ci_status="completed", pr_ci_conclusion=ci,
                      workflow_conclusion=ci, pr_ci_run_id="100", log_root=root)
        report = capture(**values, pr_draft=draft)
        state = Path(root) / report["task_id"] / "state.json"
        return report, next_action(Task.from_dict(json.loads(state.read_text())))

    def test_known_draft_waits_and_same_head_ready_reaches_existing_live_gate(self):
        with tempfile.TemporaryDirectory() as root:
            first, action = self.observe(root, "true")
            self.assertEqual(action["action"], "lease_wait")
            self.assertTrue(action["draft_wait"])
            self.assertFalse(action["completion_lease"]["allow_foreground_exit"])
            duplicate, _ = self.observe(root, "true")
            self.assertFalse(duplicate["dispatch_required"])
            unknown, waiting = self.observe(root, "")
            self.assertEqual(waiting["action"], "lease_wait")
            self.assertFalse(unknown["dispatch_required"])
            ready, result = self.observe(root, "false", event="pull_request")
            self.assertTrue(ready["dispatch_required"])
            self.assertNotEqual(first["dispatch_key"], ready["dispatch_key"])
            self.assertEqual(result["action"], "merge")
            self.assertEqual(result["head_sha"], HEAD)

    def test_draft_ci_failure_remains_repair_evidence(self):
        with tempfile.TemporaryDirectory() as root:
            _, action = self.observe(root, "true", ci="failure")
            self.assertEqual(action["action"], "repair_request")
            self.assertNotIn("draft_wait", action)

    def test_workflow_captures_draft_before_decision_and_keeps_live_gate(self):
        observer = (ROOT / "workflows/gptauto-observer.yml").read_text()
        executor = (ROOT / "workflows/gptauto-executor.yml").read_text()
        self.assertIn("--pr-draft", observer)
        self.assertIn("ready_for_review", observer)
        self.assertIn("PR is draft", executor)
        self.assertIn("steps.state.outputs.draft-wait != 'true'", executor)
        self.assertLess(executor.index("PR is draft"), executor.index("/pulls/$PR_NUMBER/merge"))
