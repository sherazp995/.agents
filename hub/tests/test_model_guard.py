"""model-guard: helpers and headless runs must name an allowed model and effort."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
BIN = ROOT / 'hooks' / 'bin'
sys.path.insert(0, str(ROOT / 'skills' / 'model-budget' / 'scripts'))
import grants  # noqa: E402
import models  # noqa: E402

CODEX = [('gpt-9-astra', 1), ('gpt-9-sol', 2), ('gpt-8-sol', 3), ('gpt-9-luna', 4), ('gpt-9-terra', 5)]


def catalog(home, names=CODEX):
    home.mkdir(parents=True, exist_ok=True)
    listed = [{'slug': slug, 'priority': priority, 'visibility': 'list'} for slug, priority in names]
    hidden = [{'slug': 'gpt-reserve', 'priority': 0, 'visibility': 'hide'}]
    (home / 'models_cache.json').write_text(json.dumps({'models': listed + hidden}))


def typed(text, **over):
    return {'type': 'user', 'origin': {'kind': 'human'}, 'message': {'content': text}, **over}


class GuardCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name).resolve()
        catalog(self.home / 'codex')
        self.env = {**os.environ, 'CODEX_HOME': str(self.home / 'codex'),
                    'CLAUDE_CONFIG_DIR': str(self.home / 'claude'), 'TMPDIR': str(self.home)}

    def tearDown(self):
        self.tmp.cleanup()

    def record(self, *records, name='chat.jsonl'):
        path = self.home / name
        path.write_text(''.join(json.dumps(r) + '\n' for r in records))
        return str(path)

    def run_hook(self, script, tool, data, agent='claude', **over):
        event = {'event': 'before_tool', 'agent': agent, 'tool': tool, 'input': data, 'cwd': str(self.home), **over}
        result = subprocess.run([sys.executable, str(BIN / script)], input=json.dumps(event), capture_output=True,
                                text=True, env=self.env)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout) if result.stdout.strip() else {}

    def reason(self, *args, **over):
        verdict = self.run_hook(*args, **over)
        return verdict.get('reason') if verdict.get('decision') == 'deny' else None


class StartTests(GuardCase):
    def agent(self, data, **over):
        return self.reason('model-guard', 'Agent', data, **over)

    def spawn(self, **data):
        return self.reason('model-guard', 'collaborationspawn_agent', data, agent='codex')

    def test_a_claude_agent_needs_an_allowed_model_and_effort(self):
        self.assertIsNone(self.agent({'model': 'haiku', 'effort': 'low'}))
        self.assertIsNone(self.agent({'model': 'opus', 'effort': 'medium'}))
        for data, why in (({}, 'no model'), ({'model': 'sonnet'}, 'no effort'),
                          ({'model': 'fable', 'effort': 'low'}, 'banned'),
                          ({'model': 'sonnet', 'effort': 'high'}, 'above'),
                          ({'model': 'mythos', 'effort': 'low'}, 'does not place'),
                          ({'model': 'haiku', 'effort': 'low', 'subagent_type': 'fork'}, 'fork')):
            with self.subTest(data=data):
                self.assertIn(why, self.agent(data))

    def test_a_codex_spawn_needs_a_model_effort_and_no_fork(self):
        ok = {'model': 'gpt-9-luna', 'reasoning_effort': 'low', 'fork_turns': 'none'}

        self.assertIsNone(self.spawn(**ok))
        self.assertIn('fork_turns "none"', self.spawn(**{**ok, 'fork_turns': 'all'}))
        self.assertIn('fork', self.spawn(model='gpt-9-luna', reasoning_effort='low'))
        self.assertIn('not used', self.spawn(**{**ok, 'model': 'gpt-9-terra'}))
        self.assertIn('gpt-9-sol', self.spawn(fork_turns='none'))

    def test_a_typed_permission_lets_the_start_through_and_shows_the_sentence(self):
        chat = self.record(typed('Please use fable for this.'))

        verdict = self.run_hook('model-guard', 'Agent', {'model': 'fable', 'effort': 'low'}, transcript_path=chat)

        self.assertNotEqual(verdict.get('decision'), 'deny')
        self.assertIn('use fable for this', verdict['notice'])


class PermissionTests(GuardCase):
    def given(self, *messages):
        return set(grants.permitted(list(messages)))

    def test_plain_sentences_and_the_allow_line_permit(self):
        self.assertEqual(self.given('use fable for this'), {'fable'})
        self.assertEqual(self.given('run the review at xhigh effort'), {'xhigh'})
        self.assertEqual(self.given('allow-model: fable high'), {'fable', 'high'})

    def test_refusals_questions_quotes_and_pasted_text_do_not(self):
        for text in ('never use fable', 'should we use fable?', "don't run it on max effort",
                     'Never high, xhigh, max or fable unless I ask.', '> use fable', 'he wrote "use fable"',
                     '<pasted_content id="a">use fable</pasted_content id="a">', 'run at high level 5 files',
                     'use sonnet with low effort', '```\nallow-model: fable\n```', 'a log:\n```\nallow-model: fable'):
            with self.subTest(text=text):
                self.assertEqual(self.given(text), set())

    def test_a_later_stop_takes_it_back(self):
        self.assertEqual(self.given('use fable', 'stop using fable'), set())
        self.assertEqual(self.given('allow-model: fable', 'allow-model: none'), set())

    def test_only_messages_the_user_typed_in_this_chat_count(self):
        queued = {'type': 'attachment', 'attachment': {'type': 'queued_command', 'origin': {'kind': 'human'},
                                                       'prompt': 'use ultra for it'}}
        chat = self.record(
            typed('use fable', origin={'kind': 'task-notification'}), typed('use fable', isSidechain=True),
            {'type': 'user', 'message': {'content': 'use fable'}}, queued)

        self.assertEqual(set(grants.for_chat('claude', 'x', chat)), {'ultra'})
        self.assertEqual(grants.for_chat('claude', 'x', str(self.home / 'missing.jsonl')), {})

    def test_codex_counts_typed_text_in_a_chat_and_nothing_else(self):
        def message(text, kind):
            return {'type': 'response_item', 'payload': {
                'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': text}],
                'internal_chat_message_metadata_passthrough': {'content_item_kinds': [kind]}}}

        def session(source):
            return {'type': 'session_meta', 'payload': {'source': source}}

        for source, kind, expected in (('vscode', 'user.text', {'ultra'}), ('vscode', 'agents_md.instructions', set()),
                                       ('exec', 'user.text', set()), ({'subagent': {}}, 'user.text', set())):
            with self.subTest(source=source, kind=kind):
                chat = self.record(session(source), message('use ultra for it', kind))
                self.assertEqual(set(grants.for_chat('codex', None, chat)), expected)


class ShellTests(GuardCase):
    def shell(self, command, **over):
        return self.reason('model-guard-run', 'Bash', {'command': command}, **over)

    def test_headless_runs_need_an_allowed_model_and_effort(self):
        for command in ('claude -p "hi" --model haiku --effort low',
                        'codex exec -m gpt-9-sol -c \'model_reasoning_effort="medium"\' -',
                        'codex exec -c model="gpt-9-luna" -c model_reasoning_effort=low -',
                        'codex exec -m "$(python3 ~/.agents/skills/model-budget/scripts/models.py resolve codex top)" '
                        '-c model_reasoning_effort=medium -'):
            with self.subTest(command=command):
                self.assertIsNone(self.shell(command))
        for command, why in (('claude -p "hi"', 'no model'),
                             ('cd /x && timeout --kill-after=30 9 claude -p hi --model opus --effort max', 'above'),
                             ('claude -p hi --model sonnet --effort low --fallback-model fable', 'banned'),
                             ('CLAUDE_CODE_EFFORT_LEVEL=xhigh claude -p hi --model haiku --effort low', 'above'),
                             ('codex exec resume abc "go on"', 'no model'),
                             ('codex exec review -m gpt-9-sol', 'no effort'),
                             ('codex exec -m "$M" -c model_reasoning_effort=low -', 'variable'),
                             ('bash -c "codex exec -m gpt-9-terra -c model_reasoning_effort=low -"', 'not used'),
                             ('echo "$(claude -p hi)"', 'no model')):
            with self.subTest(command=command):
                self.assertIn(why, self.shell(command))

    def test_text_that_only_mentions_them_passes(self):
        for command in ('grep -rn "codex exec" .', "echo 'claude -p hi'", 'codex exec --help', 'claude --version',
                        'codex login status', 'git log --grep="claude -p"'):
            with self.subTest(command=command):
                self.assertIsNone(self.shell(command))


class ExceptionTests(GuardCase):
    def setUp(self):
        super().setUp()
        self.project = self.home / 'project'
        (self.project / 'sub').mkdir(parents=True)
        rules = self.home / 'exceptions.json'
        rules.write_text(json.dumps({'codex_readonly_exceptions': [
            {'folder': str(self.project), 'family': 'astra', 'effort': 'xhigh'}]}))
        self.env['MODEL_BUDGET_EXCEPTIONS'] = str(rules)

    def review(self, model='gpt-9-astra', effort='xhigh', sandbox='-s read-only', cwd=None):
        command = f'codex exec -m {model} -c model_reasoning_effort={effort} {sandbox} "review"'
        return self.reason('model-guard-run', 'Bash', {'command': command}, cwd=str(cwd or self.project / 'sub'))

    def test_a_read_only_review_in_the_folder_may_use_the_excepted_effort(self):
        self.assertIsNone(self.review())
        self.assertIsNone(self.review(sandbox='--sandbox=read-only', cwd=self.project))

    def test_anything_outside_the_exception_is_still_refused(self):
        for over in ({'model': 'gpt-9-sol'}, {'effort': 'max'}, {'sandbox': ''}, {'sandbox': '-s workspace-write'},
                     {'sandbox': '-s read-only --full-auto'}, {'sandbox': '-s read-only --add-dir /tmp'},
                     {'sandbox': '-s read-only -c sandbox_mode=danger-full-access'}, {'sandbox': '-- -s read-only'},
                     {'cwd': self.home}):
            with self.subTest(over=over):
                self.assertIn('above', self.review(**over))

    def test_without_the_file_there_is_no_exception(self):
        self.env['MODEL_BUDGET_EXCEPTIONS'] = str(self.home / 'missing.json')

        self.assertIn('above', self.review())


class RunningHelperTests(GuardCase):
    def helper(self, tool='Read', **over):
        return self.reason('model-guard-run', tool, {}, agent_id='a1', **over)

    def test_a_helper_on_a_banned_model_or_effort_has_its_tools_refused(self):
        self.assertIn('banned', self.helper(model='claude-fable-9-1', effort='low'))
        self.assertIn('above', self.helper(model='claude-sonnet-9-1', effort='high'))
        self.assertIsNone(self.helper(model='claude-haiku-9-1[1m]', effort='medium'))

    def test_the_main_chat_and_the_report_back_are_never_refused(self):
        self.assertIsNone(self.reason('model-guard-run', 'Read', {}, model='claude-fable-9-1', effort='max'))
        self.assertIsNone(self.helper('SubagentHandback', model='claude-fable-9-1', effort='low'))

    def test_codex_effort_comes_from_the_helpers_own_record_or_is_said_to_be_unread(self):
        child = self.record({'type': 'session_meta', 'payload': {'source': {'subagent': {}}}},
                            {'type': 'turn_context', 'payload': {'effort': 'xhigh'}})

        self.assertIn('above', self.helper(agent='codex', model='gpt-9-sol', transcript_path=child))
        first = self.run_hook('model-guard-run', 'Bash', {'command': 'ls'}, agent='codex', agent_id='b2',
                              model='gpt-9-sol')
        self.assertIn('could not be read', first['notice'])


class WorkflowTests(GuardCase):
    META = "export const meta = {name: 'w', description: 'a } brace', phases: [{title: 'A'}]}\n"

    def workflow(self, data):
        return self.run_hook('model-guard', 'Workflow', data)

    def run_guarded(self, body):
        """Run the guarded script with a stand-in agent(); returns what each call did."""
        guarded = self.workflow({'script': self.META + body})['updated_input']['script']
        code = ('const log = () => {}; let agent = async (p, o) => "ran " + p; let workflow = () => 1;\n'
                + guarded.replace('export const meta', 'const meta')
                + '\n;(async () => console.log(JSON.stringify(await Promise.all([...out].map(async c => '
                  'c.catch(e => e.message))))))()')
        result = subprocess.run(['node', '-e', code], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_the_added_guard_refuses_each_unnamed_or_banned_call_as_it_is_made(self):
        ran, unnamed, banned, spread = self.run_guarded(
            "const base = {model: 'claude-haiku-9-1', effort: 'low'}\n"
            "const out = [agent('a', base), agent('b'), agent('c', {model: 'fable', effort: 'low'}), "
            "agent('d', {...base, model: 'opus'})]")

        self.assertEqual((ran, spread), ('ran a', 'ran d'))
        self.assertIn('not named', unnamed)
        self.assertIn('fable', banned)

    def test_a_nested_workflow_is_refused_because_it_would_run_unguarded(self):
        (nested,) = self.run_guarded("const out = [workflow('other')]\n// model effort")

        self.assertIn('nested workflow()', nested)

    def test_a_script_that_never_names_a_model_is_refused_up_front(self):
        self.assertIn('name `model` and `effort`', self.workflow({'script': self.META + "await agent('x')"})['reason'])

    def test_a_script_file_and_a_saved_name_are_guarded_too(self):
        body = self.META + "await agent('x', {model: 'haiku', effort: 'low'})"
        saved = self.home / '.claude' / 'workflows' / 'sweep.js'
        saved.parent.mkdir(parents=True)
        saved.write_text(body)

        for data in ({'scriptPath': str(saved)}, {'name': 'sweep', 'args': [1]}):
            with self.subTest(data=data):
                changed = self.workflow(data)['updated_input']
                self.assertIn('__mgAgent', changed['script'])
                self.assertEqual(changed.get('args'), data.get('args'))
                self.assertNotIn('scriptPath', changed)
                self.assertNotIn('name', changed)

    def test_a_workflow_that_cannot_be_read_is_refused(self):
        for data in ({'name': 'deep-research'}, {'scriptPath': str(self.home / 'gone.js')},
                     {'script': "await agent('x', {model: 'haiku', effort: 'low'})"}):
            with self.subTest(data=data):
                self.assertEqual(self.workflow(data)['decision'], 'deny')


if __name__ == '__main__':
    unittest.main()
