"""plan-guard: writing-plans sections and planning steps when a plan is written, skill delivery once per session."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HOOKS = Path(__file__).resolve().parents[2] / 'hooks'
GUARD = HOOKS / 'bin' / 'plan-guard'
SECTIONS = ['In short', 'Decisions for you', 'How it works today', 'How it will work', 'What changes',
            'Confirmed intent', 'Steps', 'Tests', 'Checks', 'Risks and not doing']
# What a plan waiting for approval quotes from the user, in the two sections that need it.
REPLIED = {'Decisions for you': 'None. Settled in the plan:', 'Confirmed intent': '- Your yes: "yes"'}


def typed(text):
    return {'type': 'user', 'origin': {'kind': 'human'}, 'message': {'role': 'user', 'content': text}}


def asked(answer, prefilled=False, tool='AskUserQuestion'):
    """A question box and its result, as Claude records them."""
    call = {'questions': [{'question': 'Which?'}]}
    if prefilled:
        call['answers'] = {'Which?': answer}
    return [{'type': 'assistant', 'message': {'content': [{'type': 'tool_use', 'id': 'q1', 'name': tool, 'input': call}]}},
            {'type': 'user', 'message': {'content': [{'type': 'tool_result', 'tool_use_id': 'q1', 'content': 'ok'}]},
             'toolUseResult': {'questions': call['questions'], 'answers': {'Which?': answer}, 'annotations': {}}}]


def plan(sections=SECTIONS, status='Approved 2026-11-04'):
    head = ['# CI-1: admins see the average', '', f'- Status: {status}' if status else '- Branch: main', '']
    return '\n'.join(head + [line for name in sections for line in (f'## {name}', '', 'text', '')])


class PlanGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / '.claude' / 'plans').mkdir(parents=True)
        self.plans = self.home / 'hub-plans'
        self.plans.mkdir()
        self.archify = self.home / 'archify'
        self.session = f'test-{id(self)}'

    def tearDown(self):
        self.tmp.cleanup()
        (HOOKS.parent / 'chats' / 'plan-guard-sessions' / self.session).unlink(missing_ok=True)

    def guard(self, tool, data, slack=None, **event):
        payload = {'event': 'after_tool', 'tool': tool, 'cwd': str(self.home), 'input': data, 'session_id': self.session,
                   **event}
        env = dict(os.environ, PLAN_GUARD_ARCHIFY=str(self.archify), PLAN_GUARD_PLANS=str(self.plans))
        env.pop('RELAY_OPERATOR_WORDS', None)  # this run may itself be a Relay chat
        if slack:
            env['RELAY_OPERATOR_WORDS'] = str(slack)
        result = subprocess.run([sys.executable, str(GUARD)], input=json.dumps(payload), capture_output=True,
                                text=True, env=env)
        return json.loads(result.stdout) if result.stdout.strip() else {}

    def write(self, text, name='fix.md', tool='Write', **event):
        path = self.home / '.claude' / 'plans' / name
        path.write_text(text)
        return self.guard(tool, {'file_path': str(path), 'content': text}, **event)

    def refusal(self, records, agent='claude', **plan_parts):
        """Why a plan waiting for approval is refused in a chat holding these records ('' when it is not)."""
        chat = self.home / 'chat.jsonl'
        chat.write_text(''.join(json.dumps(record) + '\n' for record in records))
        result = self.write(self.ready_plan(diagram=False, **plan_parts), agent=agent, transcript_path=str(chat))
        return result.get('reason', '')

    def ready_plan(self, diagram=True, log='- 2026-11-04: Plan review (codex): changes needed, two findings taken.', advisor=None,
                   yes='- Your yes: "yes"', decisions=REPLIED['Decisions for you']):
        text = {**REPLIED, 'Confirmed intent': yes, 'Decisions for you': decisions}
        head = ['# CI-1: admins see the average', '', '- Status: Waiting for approval']
        if advisor:
            head.append(f'- Advisor status: {advisor}')
        body = [line for name in SECTIONS for line in (f'## {name}', '', text.get(name, 'text'), '')]
        body += ['Follow-up ticket suggestions:', '- None', '', '## Appendix', '']
        if diagram:
            html = self.home / 'diagram.html'
            html.write_text('<html></html>')
            body += ['### Diagram', '', f'- Today and after: {html}', '']
        body += ['### Root cause', '', '- x', '', '## Log', '', log, '']
        return '\n'.join(head + [''] + body)

    def test_a_complete_plan_passes_and_gets_the_skill_once_and_the_checklist_per_plan(self):
        first = self.write(plan())
        again = self.write(plan())
        other = self.write(plan(), name='other.md')

        self.assertNotIn('decision', first)
        self.assertIn('writing-plans', first['context'])
        self.assertIn('Planning steps', first['context'])
        self.assertEqual(again, {})
        self.assertNotIn('writing-plans skill)', other['context'])
        self.assertIn('Planning steps', other['context'])

    def test_a_missing_section_and_status_line_are_reported(self):
        result = self.write(plan([name for name in SECTIONS if name != 'How it works today'], status=None))

        self.assertEqual(result['decision'], 'deny')
        self.assertIn('"## How it works today"', result['reason'])
        self.assertIn('no "Status:" line', result['reason'])

    def test_sections_out_of_order_are_reported(self):
        swapped = SECTIONS[:7] + ['Checks', 'Tests'] + SECTIONS[9:]
        self.assertIn('out of order', self.write(plan(swapped))['reason'])

    def test_an_edit_is_checked_against_the_whole_file(self):
        self.write(plan())  # use up the session's skill delivery
        path = self.home / '.claude' / 'plans' / 'fix.md'
        path.write_text(plan([name for name in SECTIONS if name != 'Tests']))

        result = self.guard('Edit', {'file_path': str(path), 'old_string': 'a', 'new_string': 'b'})

        self.assertIn('"## Tests"', result['reason'])

    def test_markdown_outside_the_plan_folders_is_ignored(self):
        (self.home / 'README.md').write_text('# Readme\n')
        self.assertEqual(self.guard('Write', {'file_path': str(self.home / 'README.md'), 'content': '# Readme\n'}), {})

    def test_codex_patches_are_checked(self):
        path = self.home / '.codex' / 'plans' / 'fix.md'
        path.parent.mkdir(parents=True)
        path.write_text(plan(SECTIONS[:-1]))

        result = self.guard('apply_patch', {'command': f'*** Begin Patch\n*** Add File: {path}\n+x\n*** End Patch'})

        self.assertIn('"## Risks and not doing"', result['reason'])

    def test_a_plan_waiting_for_approval_with_every_step_passes(self):
        self.archify.mkdir()
        self.assertNotIn('decision', self.write(self.ready_plan()))

    def test_a_plan_waiting_for_approval_without_its_steps_is_refused(self):
        self.archify.mkdir()

        reason = self.write(plan(status='Waiting for approval'))['reason']

        self.assertIn('Follow-up ticket suggestions', reason)
        self.assertIn('no "## Log" section', reason)
        self.assertIn('archify diagram', reason)

    def test_a_log_without_the_other_models_plan_review_is_refused(self):
        self.archify.mkdir()
        reason = self.write(self.ready_plan(log='- 2026-11-04: plan written.'))['reason']
        self.assertIn('plan review by the other model', reason)

    def test_an_unavailable_plan_review_is_accepted_when_logged(self):
        self.archify.mkdir()
        result = self.write(self.ready_plan(log='- 2026-11-04: Plan review: unavailable (usage limit on every login).'))
        self.assertNotIn('decision', result)

    def test_a_diagram_link_to_a_missing_file_is_refused(self):
        self.archify.mkdir()
        text = self.ready_plan().replace(str(self.home / 'diagram.html'), str(self.home / 'gone.html'))
        self.assertIn('points to no file', self.write(text)['reason'])

    def test_no_diagram_is_needed_when_archify_is_not_installed(self):
        self.assertNotIn('decision', self.write(self.ready_plan(diagram=False)))

    def test_a_rethink_plan_needs_its_sections(self):
        self.archify.mkdir()
        reason = self.write(self.ready_plan(advisor='agreed'))['reason']
        self.assertIn('## Review pre-check', reason)
        self.assertIn('## Advisor opinions', reason)

    def test_a_shell_edit_checks_recently_changed_plans_once_per_version(self):
        self.archify.mkdir()
        path = self.plans / 'scripted.md'
        path.write_text(plan())
        self.guard('Write', {'file_path': str(path), 'content': plan()})  # this session's plan
        path.write_text(plan(status='Waiting for approval'))  # then a script edits it without naming it

        first = self.guard('Bash', {'command': 'python3 edit.py'})
        second = self.guard('Bash', {'command': 'ls'})

        self.assertIn('no "## Log" section', first['reason'])
        self.assertEqual(second, {})

    def test_a_shell_command_leaves_another_sessions_plan_alone_unless_it_names_it(self):
        (self.plans / 'theirs.md').write_text(plan(status=None))

        self.assertEqual(self.guard('Bash', {'command': 'ls'}), {})
        self.assertIn('no "Status:" line', self.guard('Bash', {'command': 'python3 fix.py theirs.md'})['reason'])

    def test_approval_needs_the_quoted_yes_and_an_answer_to_every_question(self):
        questions = '### 1. Where?\n\n- Answer: "there"\n\n### 2. When?\n\n- We recommend now.'
        open_plan = self.ready_plan(diagram=False, yes='```\n- Your yes: "yes"\n```', decisions=questions)

        while_asking = self.write(open_plan.replace('Waiting for approval', 'Waiting for your decisions'))
        reason = self.write(open_plan)['reason']

        self.assertNotIn('decision', while_asking)
        self.assertIn('- Your yes:', reason)
        self.assertIn('"2. When?"', reason)
        self.assertNotIn('"1. Where?"', reason)

    def test_decisions_without_questions_must_say_none(self):
        self.assertIn('does not start with "None"', self.refusal([], decisions='- Where or when?'))

    def test_a_quote_must_be_something_the_user_typed(self):
        chat = [typed('Sure.  Go for it, but use "strict mode"'), typed('Also:\n- don’t push')]

        self.assertEqual(self.refusal(chat, yes='- Your yes: "go for it, but use "strict mode""'), '')
        self.assertEqual(self.refusal(chat, yes="- Your yes: \"don't push\""), '')
        self.assertIn('"ship it" is not in anything the user typed', self.refusal(chat, yes='- Your yes: "ship it"'))

    def test_words_the_user_did_not_write_do_not_count(self):
        report = {'type': 'user', 'origin': {'kind': 'task-notification'}, 'message': {'content': 'yes'}}
        cases = {
            'pasted': [typed('<pasted_content id="1">\nyes\n</pasted_content>')],
            'code block': [typed('see\n```\nyes\n```')],
            'quote block': [typed('they wrote\n> Fine. Yes')],
            'a helper report': [typed('hello'), report],
            'mid sentence': [typed('I never said yes')],
            'part of a word': [typed('yesterday was fine')],
        }
        for case, chat in cases.items():
            with self.subTest(case):
                self.assertIn('is not in anything', self.refusal(chat))

    def test_a_picked_answer_counts_unless_the_agent_filled_it_in(self):
        self.assertEqual(self.refusal([typed('hi'), *asked('yes')]), '')
        self.assertIn('is not in anything', self.refusal([typed('hi'), *asked('yes', prefilled=True)]))
        self.assertIn('is not in anything', self.refusal([typed('hi'), *asked('yes', tool='Lookup')]))
        declined = asked('yes')
        declined[1]['toolUseResult'] = 'The user declined'
        helper = [dict(record, isSidechain=True) for record in asked('yes')]
        self.assertIn('is not in anything', self.refusal([typed('hi'), *declined]))
        self.assertIn('is not in anything', self.refusal([typed('hi'), *helper]))

    def test_a_chat_that_records_no_words_of_the_user_is_checked_for_the_lines_only(self):
        slack = {'type': 'user', 'promptSource': 'sdk', 'message': {'content': 'hello'}}

        self.assertEqual(self.refusal([slack]), '')
        self.assertIn('- Your yes:', self.refusal([slack], yes='text'))

    def test_a_codex_reply_is_read_from_its_own_record(self):
        chat = [{'type': 'response_item', 'payload': {
            'role': 'user', 'content': [{'type': 'input_text', 'text': 'yes'}],
            'internal_chat_message_metadata_passthrough': {'content_item_kinds': ['user.text']}}}]

        self.assertEqual(self.refusal(chat, agent='codex'), '')
        self.assertIn('is not in anything', self.refusal(chat, agent='codex', yes='- Your yes: "no"'))

    def slack_thread(self, *messages):
        """A thread's folder of operator messages, as Relay keeps them."""
        folder = self.home / 'operator-words' / 'C1_1700.1'
        folder.mkdir(parents=True)
        for number, (name, text) in enumerate(messages):
            (folder / f'{number}.json').write_text(json.dumps({'id': str(number), 'principalId': 'p', 'name': name, 'text': text}))
        return folder

    def queued(self):
        return [json.loads(path.read_text()) for path in sorted((self.home / 'operator-words' / 'accepted').glob('*'))]

    def slack_reason(self, folder, yes, **plan_parts):
        plan_text = self.ready_plan(diagram=False, yes=yes, **plan_parts)
        return self.write(plan_text, slack=folder).get('reason', '')

    def test_a_slack_answer_passes_under_its_operators_name_and_is_queued_for_the_audit_log(self):
        folder = self.slack_thread(('Sam', 'yes, build it'), ('Ana', 'later'))

        unnamed = self.slack_reason(folder, '- Your yes: "yes, build it"')
        misnamed = self.slack_reason(folder, '- Your yes: "yes, build it" (Ana, Slack)')
        refused_elsewhere = self.slack_reason(folder, '- Your yes: "yes, build it" (Sam, Slack)', decisions='Which?')

        self.assertIn('write (Sam, Slack) after the quote', unnamed)
        self.assertIn('write (Sam, Slack) after the quote', misnamed)
        self.assertNotIn('Slack', refused_elsewhere)
        self.assertEqual(self.queued(), [])

        self.assertEqual(self.slack_reason(folder, '- Your yes: "yes, build it" (Sam, Slack)'), '')
        plan_file = str((self.home / '.claude' / 'plans' / 'fix.md').resolve())
        self.assertEqual(self.queued(), [{'id': '0', 'plan': plan_file, 'thread': 'C1_1700.1', 'words': 'yes, build it'}])

    def test_a_slack_quote_that_jumps_over_a_code_block_is_refused(self):
        folder = self.slack_thread(('Sam', 'yes ```x``` build it'))

        self.assertIn('quote the reply as written', self.slack_reason(folder, '- Your yes: "yes build it" (Sam, Slack)'))
        self.assertEqual(self.queued(), [])

    def test_a_chat_relay_started_never_passes_on_the_lines_alone(self):
        nothing_kept = self.home / 'operator-words' / 'C2_1'

        self.assertIn('an operator said in its Slack thread', self.slack_reason(nothing_kept, '- Your yes: "yes" (Sam, Slack)'))

    def test_a_slack_answer_that_cannot_be_queued_is_not_accepted(self):
        folder = self.slack_thread(('Sam', 'yes'))
        (folder.parent / 'accepted').write_text('a file where the queue folder goes')

        self.assertIn('could not be queued for the audit log', self.slack_reason(folder, '- Your yes: "yes" (Sam, Slack)'))


if __name__ == '__main__':
    unittest.main()
