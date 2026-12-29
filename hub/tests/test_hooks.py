"""The hook adapter's timeout and Stop handling."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HOOKS = Path(__file__).resolve().parents[2] / 'hooks'
ADAPTER = HOOKS / 'adapters' / 'run.py'


class AdapterTimeoutTests(unittest.TestCase):
    def run_slow(self, sleep_seconds, timeout):
        with tempfile.TemporaryDirectory() as tmp:
            hooks = Path(tmp)
            (hooks / 'adapters').mkdir()
            (hooks / 'bin').mkdir()
            adapter = hooks / 'adapters' / 'run.py'
            adapter.write_text(ADAPTER.read_text())
            marker = hooks / 'child-finished'
            script = hooks / 'bin' / 'slow'
            # The script starts a child (like codex exec) that outlives it unless the whole group dies.
            script.write_text(f"#!/bin/sh\n(sleep {sleep_seconds}; touch {marker}) &\nwait\n"
                              "echo '{\"decision\": \"deny\", \"reason\": \"FINISH: x\"}'\n")
            script.chmod(0o755)
            native = {'hook_event_name': 'Stop', 'transcript_path': '/t.jsonl'}
            result = subprocess.run([sys.executable, str(adapter), 'codex', 'slow', '--timeout', str(timeout)],
                                    input=json.dumps(native), capture_output=True, text=True)
            import time
            time.sleep(sleep_seconds + 0.5)
            return result, marker.exists()

    def test_a_check_slower_than_30s_default_but_within_its_timeout_still_blocks(self):
        result, _ = self.run_slow(sleep_seconds=1, timeout=5)

        self.assertEqual(result.returncode, 2)

    def test_a_timed_out_check_leaves_no_process_behind(self):
        result, child_finished = self.run_slow(sleep_seconds=2, timeout=1)

        self.assertEqual(result.returncode, 0)  # fail-open: the turn may end
        self.assertFalse(child_finished)


class AdapterStopTests(unittest.TestCase):
    def test_a_deny_on_stop_blocks_the_turn_in_the_native_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            hooks = Path(tmp)
            (hooks / 'adapters').mkdir()
            (hooks / 'bin').mkdir()
            adapter = hooks / 'adapters' / 'run.py'
            adapter.write_text(ADAPTER.read_text())
            script = hooks / 'bin' / 'probe'
            script.write_text('#!/bin/sh\necho \'{"decision": "deny", "reason": "finish the tests"}\'\n')
            script.chmod(0o755)
            native = {'hook_event_name': 'Stop', 'transcript_path': '/t.jsonl', 'stop_hook_active': False}

            result = subprocess.run([sys.executable, str(adapter), 'codex', 'probe'], input=json.dumps(native),
                                    capture_output=True, text=True)

        self.assertEqual(result.returncode, 2)
        self.assertEqual(json.loads(result.stdout), {'decision': 'block', 'reason': 'finish the tests'})


class AdapterVerdictTests(unittest.TestCase):
    def answer(self, verdict):
        with tempfile.TemporaryDirectory() as tmp:
            hooks = Path(tmp)
            (hooks / 'adapters').mkdir()
            (hooks / 'bin').mkdir()
            adapter = hooks / 'adapters' / 'run.py'
            adapter.write_text(ADAPTER.read_text())
            script = hooks / 'bin' / 'probe'
            script.write_text(f"#!/bin/sh\ncat <<'JSON'\n{json.dumps(verdict)}\nJSON\n")
            script.chmod(0o755)
            result = subprocess.run([sys.executable, str(adapter), 'claude', 'probe'], capture_output=True, text=True,
                                    input=json.dumps({'hook_event_name': 'PreToolUse', 'tool_name': 'Workflow'}))
            return result.returncode, json.loads(result.stdout or '{}')

    def test_a_changed_input_leaves_the_permission_question_to_the_tool(self):
        code, output = self.answer({'updated_input': {'script': 'x'}, 'notice': 'seen'})

        self.assertEqual((code, output['systemMessage']), (0, 'seen'))
        self.assertEqual(output['hookSpecificOutput'], {'hookEventName': 'PreToolUse', 'updatedInput': {'script': 'x'}})

    def test_a_changed_input_and_extra_text_do_not_drop_an_ask_or_a_deny(self):
        both = {'updated_input': {'script': 'x'}, 'context': 'read this', 'reason': 'why'}

        _, asked = self.answer({**both, 'decision': 'ask'})
        denied_code, denied = self.answer({**both, 'decision': 'deny'})

        specific = asked['hookSpecificOutput']
        self.assertEqual((specific['permissionDecision'], specific['additionalContext'], specific['updatedInput']),
                         ('ask', 'read this', {'script': 'x'}))
        self.assertEqual(denied_code, 2)
        self.assertIn('read this', json.dumps(denied))
        self.assertNotIn('updatedInput', json.dumps(denied))


if __name__ == '__main__':
    unittest.main()
