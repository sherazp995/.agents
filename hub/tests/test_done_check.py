"""The done-check Stop hook: a finished task is checked once, by a fresh checker unless only prose changed."""
from importlib.machinery import SourceFileLoader
import json
import os
import shutil
from pathlib import Path
import subprocess
import tempfile
import unittest
import unittest.mock

HOOK = Path(__file__).resolve().parents[2] / 'hooks' / 'bin' / 'done-check'
hook = SourceFileLoader('done_check', str(HOOK)).load_module()


def prompt(text='add the export button'):
    return {'type': 'user', 'message': {'role': 'user', 'content': text}}


def tool(name, **tool_input):
    return {'type': 'assistant', 'message': {'content': [
        {'type': 'tool_use', 'id': 't1', 'name': name, 'input': tool_input}]}}


def stamped(record, timestamp):
    return {**record, 'timestamp': timestamp}


def said(text):
    return {'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': text}]}}


def codex_exec(argv, workdir=None):
    return {'type': 'response_item', 'payload': {'type': 'function_call', 'name': 'exec_command', 'call_id': 'c1',
                                                 'arguments': json.dumps({'cmd': argv, 'workdir': workdir})}}


def result(text, is_error=False, tool_use_id='t1'):
    return {'type': 'user', 'message': {'role': 'user', 'content': [
        {'type': 'tool_result', 'tool_use_id': tool_use_id, 'content': text, 'is_error': is_error}]}}


def codex_output(text, call_id='c1'):
    return {'type': 'response_item', 'payload': {'type': 'function_call_output', 'call_id': call_id, 'output': text}}


def codex_message(role, text):
    return {'type': 'response_item', 'payload': {'type': 'message', 'role': role, 'content': [
        {'type': 'input_text' if role == 'user' else 'output_text', 'text': text}]}}


class DoneCheckTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.repo = self.dir / 'repo'
        self.repo.mkdir()
        for args in (['init', '-q'], ['config', 'user.email', 't@t'], ['config', 'user.name', 't']):
            subprocess.run(['git', *args], cwd=self.repo, check=True)
        (self.repo / 'a.py').write_text('x = 1\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'start')
        self.transcript = self.dir / 'transcript.jsonl'
        patch = unittest.mock.patch.object(hook, 'STATE', self.dir / 'state')
        patch.start()
        self.addCleanup(patch.stop)

    def git(self, *args):
        subprocess.run(['git', *args], cwd=self.repo, check=True)

    def stop(self, *records):
        with self.transcript.open('a') as handle:
            handle.writelines(json.dumps(record) + '\n' for record in records)
        return hook.verdict({'cwd': str(self.repo), 'session_id': 's1', 'transcript_path': str(self.transcript)})

    def edit_and_claim(self, text='Done: the export button works and its spec passes.'):
        (self.repo / 'a.py').write_text('x = 2\n')
        return self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')), said(text))

    def test_a_question_turn_ends_untouched(self):
        self.assertIsNone(self.stop(prompt('what does a.py do?'), said('It sets x. Done.')))

    def test_work_in_progress_ends_untouched_even_when_it_says_not_done(self):
        self.assertIsNone(self.edit_and_claim('I changed a.py; next I will add the spec.'))
        self.assertIsNone(self.edit_and_claim("Not done yet: the spec isn't finished."))
        self.assertIsNone(self.edit_and_claim('Is it done? Once the spec is done I will commit.'))

    def test_a_done_claim_asks_for_one_completion_and_correctness_check_with_the_request(self):
        result = self.edit_and_claim()
        self.assertEqual(result['decision'], 'deny')
        for words in (f'memory show --cwd {self.repo.resolve()}', 'add the export button', '`git diff HEAD`',
                      'skills/done-check/SKILL.md'):
            self.assertIn(words, result['reason'])
        skill = self.skill()
        for words in ('COMPLETION', 'CORRECTNESS', 'RULES (59 and 60', 'MEMORY', 'DONE-CHECK: PASS'):
            self.assertIn(words, skill)

    def skill(self):
        return (hook.HUB / 'skills' / 'done-check' / 'SKILL.md').read_text()

    def test_a_code_change_gets_a_fresh_checker(self):
        reason = self.edit_and_claim()['reason']
        self.assertIn('Mode: code', reason)
        self.assertIn('fresh read-only subagent', reason)
        self.assertNotIn('prose-only', reason)

    def test_a_prose_only_change_is_checked_by_the_agent_itself(self):
        (self.repo / 'README.md').write_text('# Export\n')
        reason = self.stop(prompt(), tool('Write', file_path=str(self.repo / 'README.md')),
                           said('Done: the README explains the export.'))['reason']
        self.assertIn('Mode: prose-only', reason)
        self.assertNotIn('fresh read-only subagent', reason)

    def test_a_txt_file_such_as_requirements_gets_a_fresh_checker(self):
        (self.repo / 'requirements.txt').write_text('requests==2\n')
        reason = self.stop(prompt(), tool('Write', file_path=str(self.repo / 'requirements.txt')),
                           said('Done: pinned requests.'))['reason']
        self.assertIn('fresh read-only subagent', reason)

    def test_prose_plus_one_config_file_still_gets_a_fresh_checker(self):
        (self.repo / 'README.md').write_text('# Export\n')
        (self.repo / 'settings.json').write_text('{}\n')
        reason = self.stop(prompt(), tool('Write', file_path=str(self.repo / 'settings.json')),
                           said('Done: settings and README updated.'))['reason']
        self.assertIn('fresh read-only subagent', reason)

    def test_a_commit_triggers_the_check_on_that_commit_even_without_a_claim(self):
        (self.repo / 'a.py').write_text('x = 3\n')
        self.git('commit', '-qam', 'Add export button')
        result = self.stop(prompt(), tool('Bash', command='git commit -m "Add export button"'), said('Committed.'))
        head = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=self.repo, capture_output=True, text=True).stdout
        self.assertIn(f'`git show {head.strip()}`', result['reason'])

    def test_a_commit_hands_the_checker_anything_still_uncommitted_too(self):
        (self.repo / 'a.py').write_text('x = 3\n')
        self.git('commit', '-qam', 'Add export button')
        (self.repo / 'a.py').write_text('x = 4\n')
        result = self.stop(prompt(), tool('Bash', command='git commit -m "Add export button"'), said('Committed.'))
        self.assertIn('plus `git diff HEAD` and any new untracked files there if anything is still uncommitted',
                      result['reason'])

    def test_a_commit_git_guard_blocked_does_not_check_the_previous_commit(self):
        later = '2999-01-01T00:00:00Z'  # the turn started after HEAD was made, so this turn made no commit
        self.assertIsNone(self.stop(stamped(prompt(), later), tool('Bash', command='git commit -m "x"'),
                                    said('git-guard blocked the commit.')))
        earlier = '2000-01-01T00:00:00Z'
        (self.repo / 'a.py').write_text('x = 3\n')
        self.git('commit', '-qam', 'Add export button')
        result = self.stop(stamped(prompt(), earlier), tool('Bash', command='git commit -m "x"'), said('ok'))
        self.assertEqual(result['decision'], 'deny')

    def test_a_checked_new_file_edited_again_is_checked_again(self):
        new = self.repo / 'b.py'
        new.write_text('y = 1\n')
        self.assertEqual(self.stop(prompt(), tool('Write', file_path=str(new)), said('Done.'))['decision'], 'deny')
        self.assertIsNone(self.stop(said('DONE-CHECK: PASS')))
        new.write_text('y = 2\n')
        result = self.stop(prompt('change y'), tool('Edit', file_path=str(new)), said('Done.'))
        self.assertEqual(result['decision'], 'deny')

    def test_a_prompt_queued_mid_turn_steers_it_and_keeps_its_work(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        result = self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')), prompt('also keep the CSV header'),
                           said('Done.'))
        for words in ('add the export button', 'also keep the CSV header'):
            self.assertIn(words, result['reason'])

    def test_several_prompts_queued_in_a_row_all_steer_the_same_turn(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        result = self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')), prompt('also keep the CSV header'),
                           prompt('and sort by date'), said('Done.'))
        for words in ('add the export button', 'also keep the CSV header', 'and sort by date'):
            self.assertIn(words, result['reason'])

    def test_a_correction_queued_after_a_long_request_reaches_the_checker(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        result = self.stop(prompt('add the export button ' + 'x' * 3000), tool('Edit', file_path=str(self.repo / 'a.py')),
                           prompt('keep the CSV header'), said('Done.'))
        self.assertIn('keep the CSV header', result['reason'])

    def test_a_task_notification_after_the_reply_does_not_reopen_the_turn(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        notification = {'type': 'user', 'message': {'role': 'user', 'content': [
            {'type': 'text', 'text': '<task-notification>agent finished</task-notification>'}]}}
        self.assertIsNone(self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')),
                                    said('I changed a.py; the spec comes next.'), notification,
                                    prompt('what does a.py do?'), said('It sets x. Done.')))

    def test_a_prompt_after_an_interrupt_starts_a_new_turn(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        self.assertIsNone(self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')),
                                    prompt('[Request interrupted by user for tool use]'),
                                    prompt('what does a.py do?'), said('It sets x. Done.')))

    def test_work_in_another_repo_is_checked_there_not_in_the_session_folder(self):
        session = self.dir / 'session'
        session.mkdir()
        subprocess.run(['git', 'init', '-q'], cwd=session, check=True)
        (self.repo / 'a.py').write_text('x = 3\n')
        self.git('commit', '-qam', 'Add export button')
        head = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=self.repo, capture_output=True, text=True).stdout
        with self.transcript.open('a') as handle:
            handle.writelines(json.dumps(r) + '\n' for r in (
                prompt(), tool('Bash', command=f'cd {self.repo} && git commit -m "Add export button"'), said('ok')))
        result = hook.verdict({'cwd': str(session), 'session_id': 's1', 'transcript_path': str(self.transcript)})
        self.assertIn(f'`git show {head.strip()}` in {self.repo.resolve()}', result['reason'])

    def test_a_codex_commit_in_its_own_workdir_is_checked_in_that_repo(self):
        (self.repo / 'a.py').write_text('x = 3\n')
        self.git('commit', '-qam', 'Add export button')
        with self.transcript.open('a') as handle:
            handle.writelines(json.dumps(r) + '\n' for r in (
                prompt(), codex_exec(['git', 'commit', '-m', 'x'], workdir=str(self.repo)), said('ok')))
        result = hook.verdict({'cwd': str(self.dir), 'session_id': 's1', 'transcript_path': str(self.transcript)})
        self.assertIn(f'in {self.repo.resolve()}', result['reason'])

    def test_a_round_logged_as_a_new_prompt_still_ends_the_round(self):
        self.edit_and_claim()
        (self.repo / 'a.py').write_text('x = 5\n')
        self.assertIsNone(self.stop(prompt('<hook continuation>'), tool('Edit', file_path=str(self.repo / 'a.py')),
                                    said('Fixed the spec.\nDONE-CHECK: PASS')))
        self.assertIsNone(self.stop(said('Done.')))

    def test_codex_response_messages_trigger_and_finish_one_check(self):
        result = self.stop(codex_message('user', 'correct the timeout example'),
                           codex_exec('git commit --amend --no-edit'),
                           codex_message('assistant', 'Done.'))
        self.assertIsNotNone(result)
        self.assertEqual(result['decision'], 'deny')
        self.assertIn('correct the timeout example', result['reason'])
        self.assertIsNone(self.stop(codex_message('assistant', 'DONE-CHECK: PASS')))
        self.assertIsNone(self.stop())

    def test_codex_injected_context_mid_turn_does_not_start_a_new_turn(self):
        result = self.stop(codex_message('user', 'correct the timeout example'),
                           codex_exec('git commit --amend --no-edit'),
                           codex_message('user', '# AGENTS.md instructions for /repo\n<INSTRUCTIONS>...'),
                           codex_message('assistant', 'Committed.'))
        self.assertIn('correct the timeout example', result['reason'])

    def test_codex_question_does_not_inherit_a_previous_turns_commit(self):
        self.assertIsNone(self.stop(
            codex_message('user', 'correct the timeout example'),
            codex_exec('git commit --amend --no-edit'),
            codex_message('assistant', 'Done.'),
            codex_message('user', 'what is the timeout?'),
            codex_message('assistant', '60 seconds.')))

    def test_a_claude_correction_and_failed_command_reach_the_checker_as_incidents(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        reason = self.stop(prompt(), tool('Bash', command='python3 -m unittest a_test'),
                           result('Exit code 1\nFAILED (errors=1)', is_error=True),
                           prompt('no, keep the old header'), tool('Edit', file_path=str(self.repo / 'a.py')),
                           said('Done.'))['reason']
        for words in ('## Incidents (possible mistakes', 'no, keep the old header', '`python3 -m unittest a_test` gave: Exit code 1'):
            self.assertIn(words, reason)

    def test_a_codex_correction_and_failed_command_reach_the_checker_as_incidents(self):
        reason = self.stop(codex_message('user', 'add the export button'), codex_exec(['npm', 'test']),
                           codex_output('Chunk ID: a1\nProcess exited with code 2\nOutput:\nTypeError'),
                           codex_message('user', 'that broke the import, revert it'),
                           codex_exec('git commit --amend --no-edit'), codex_message('assistant', 'Done.'))['reason']
        for words in ('## Incidents (possible mistakes', 'that broke the import, revert it', '`npm test` gave: Chunk ID: a1'):
            self.assertIn(words, reason)

    def test_an_edit_after_a_review_result_is_an_incident(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        reason = self.stop(prompt(), tool('Agent', prompt='review the diff'),
                           result('Review done. One finding: a.py drops the header.'),
                           tool('Edit', file_path=str(self.repo / 'a.py')), said('Done.'))['reason']
        self.assertIn(f'Files edited after a review result:\n- {self.repo / "a.py"}', reason)

    def test_a_turn_without_incidents_skips_lessons(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        reason = self.stop(prompt(), tool('Bash', command='python3 -m unittest a_test'), result('Exit code 0\nOK'),
                           tool('Edit', file_path=str(self.repo / 'a.py')), said('Done.'))['reason']
        self.assertIn('The turn has no incidents', reason)
        self.assertNotIn('LESSONS:', reason)

    def test_the_autonomous_policy_appears_only_in_an_autonomous_run(self):
        plain = self.edit_and_claim()['reason']
        self.assertNotIn('autonomous run', plain)
        self.assertNotIn('keep the run directory', plain)
        self.transcript.unlink()
        shutil.rmtree(self.dir / 'state')
        with unittest.mock.patch.dict('os.environ', {'AGENTS_AUTONOMOUS_RUN': '/runs/r1'}):
            reason = self.edit_and_claim()['reason']
        for words in ('autonomous run', 'fix only findings this change introduced', '/runs/r1/report.md',
                      'delete only temp files: keep the run directory /runs/r1 and its deliverables'):
            self.assertIn(words, reason)

    def test_a_commit_an_autonomous_run_recorded_is_not_checked_again(self):
        (self.repo / 'a.py').write_text('x = 3\n')
        self.git('commit', '-qam', 'Add export button')
        head = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=self.repo, capture_output=True, text=True).stdout.strip()
        run_dir = self.dir / 'run'
        run_dir.mkdir()
        (run_dir / 'state.json').write_text(json.dumps({'tasks': {'t1': {'worktree': str(self.repo), 'commit': head}}}))
        turn = (prompt(), tool('Bash', command='git commit -m "Add export button"'), said('Committed.'))
        with unittest.mock.patch.dict('os.environ', {'AGENTS_AUTONOMOUS_RUN': str(run_dir)}):
            self.assertIsNone(self.stop(*turn))
            (self.repo / 'a.py').write_text('x = 4\n')  # a change after the run's commit is still checked
            self.assertEqual(self.stop(*turn)['decision'], 'deny')

    def test_the_check_lists_every_prompt_of_the_turn(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        reason = self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')), prompt('also keep the CSV header'),
                           said('Done.'))['reason']
        self.assertIn("This turn's prompts, in order:", reason)
        self.assertNotIn('The latest prompt was', reason)

    def test_a_pass_runs_storage_cleanup_first_and_its_line_sits_above_the_done_check_line(self):
        reason = self.skill()
        self.assertIn('Only when you will end with PASS: first follow the storage-cleanup skill', reason)
        self.assertIn('end-of-task mode', reason)
        self.assertIn('just above the DONE-CHECK line', reason)
        self.assertIn('Ending with OPEN skips it', reason)
        # The cleanup step comes before the closing instruction, which stays the last thing the agent reads.
        self.assertLess(reason.index('storage-cleanup'), reason.index('Then end with exactly one line'))

    def test_the_terminal_gets_a_short_message_that_names_the_skill_and_the_facts_file(self):
        full = self.edit_and_claim()
        shown = hook.shorten(full, 's1')
        path = Path(shown['reason'].split('facts in ')[1].split('. When a checker')[0])
        self.assertEqual(path.read_text(), full['reason'])
        self.assertLess(len(shown['reason']), 800)
        self.assertIn('Skill tool, skill: done-check', shown['reason'])
        self.assertNotIn('add the export button', shown['reason'])
        self.assertIn('write the full answer to the user\'s request again', shown['reason'])
        self.assertTrue(shown['reason'].endswith('DONE-CHECK: OPEN: <what is still open, one line>'))

    def test_the_agent_is_told_to_repeat_the_answer_in_its_final_message(self):
        reason = self.skill()
        self.assertIn("write the full answer to the user's request again, in the final message itself", reason)
        self.assertLess(reason.index('write the full answer'), reason.index('Then end with exactly one line'))

    def test_the_chat_that_owns_a_here_run_gets_the_policy(self):
        runs = self.dir / 'runs'
        run_dir = runs / 'r2'
        run_dir.mkdir(parents=True)
        (run_dir / 'state.json').write_text(json.dumps({
            'mode': 'here', 'owner': {'session': 's1', 'pid': os.getpid()}, 'report_claimed': False,
            'groups': [{'status': 'pending'}]}))
        (runs / 'here-sessions').mkdir()
        (runs / 'here-sessions' / 's1').write_text(str(run_dir))
        with unittest.mock.patch.dict('os.environ', {'AGENTS_AUTONOMOUS_ROOT': str(runs)}):
            os.environ.pop('AGENTS_AUTONOMOUS_RUN', None)
            reason = self.edit_and_claim()['reason']
        for words in ('autonomous run', str(run_dir / 'report.md'), 'never MISSING'):
            self.assertIn(words, reason)

    def state(self):
        return json.loads(next((self.dir / 'state').glob('*.json')).read_text())

    def test_a_pass_ends_the_turn_and_the_same_change_is_never_rechecked(self):
        self.assertEqual(self.edit_and_claim()['decision'], 'deny')
        (self.repo / 'a.py').write_text('x = 5\n')  # the checker's fix
        self.assertIsNone(self.stop(said('Fixed the spec.\nDONE-CHECK: PASS  ')))
        self.assertEqual(self.state()['passed'], [hook.change_key(self.repo.resolve())[1]])
        self.assertIsNone(self.stop(prompt('anything else?'), said('Done.')))

    def test_open_malformed_or_missing_results_end_the_turn_without_counting_as_passed(self):
        for ending in ('DONE-CHECK: OPEN: the CSV header spec fails', 'DONE-CHECK: PASSED', 'Fixed it.'):
            with self.subTest(ending=ending):
                self.transcript.unlink(missing_ok=True)
                shutil.rmtree(self.dir / 'state', ignore_errors=True)
                self.assertEqual(self.edit_and_claim()['decision'], 'deny')
                self.assertIsNone(self.stop(said(ending)))
                self.assertIsNone(self.stop(said('Done.')))  # repeated Stops in that turn never loop
                self.assertEqual(self.state()['passed'], [])
                self.assertEqual(self.state()['open'], hook.change_key(self.repo.resolve())[1])

    def test_unchanged_work_left_open_is_checked_again_when_a_later_turn_says_it_is_done(self):
        for later in ('is it finished now?', 'add the export button'):  # a new prompt, or the same text again
            with self.subTest(later=later):
                self.transcript.unlink(missing_ok=True)
                shutil.rmtree(self.dir / 'state', ignore_errors=True)
                self.edit_and_claim()
                self.stop(said('DONE-CHECK: OPEN: the CSV header spec fails'))
                result = self.stop(prompt(later), said('Done: the spec passes now.'))
                self.assertEqual(result['decision'], 'deny')

    def test_a_question_after_open_work_ends_untouched(self):
        self.edit_and_claim()
        self.stop(said('DONE-CHECK: OPEN: the CSV header spec fails'))
        self.assertIsNone(self.stop(prompt('what does a.py do?'), said('It sets x.')))

    def test_a_retry_of_open_committed_work_reviews_that_commit_in_its_repo(self):
        session = self.dir / 'session'
        session.mkdir()
        subprocess.run(['git', 'init', '-q'], cwd=session, check=True)
        (self.repo / 'a.py').write_text('x = 3\n')
        self.git('commit', '-qam', 'Add export button')
        head = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=self.repo, capture_output=True, text=True).stdout
        with self.transcript.open('a') as handle:
            handle.writelines(json.dumps(r) + '\n' for r in (
                prompt(), tool('Bash', command=f'cd {self.repo} && git commit -m "Add export button"'), said('ok'),
                said('DONE-CHECK: OPEN: the spec fails')))
        event = {'cwd': str(session), 'session_id': 's1', 'transcript_path': str(self.transcript)}
        self.assertIsNotNone(hook.verdict(event))  # the commit's check
        self.assertIsNone(hook.verdict(event))  # its OPEN result
        with self.transcript.open('a') as handle:
            handle.writelines(json.dumps(r) + '\n' for r in (prompt('retry'), said('Done, it passes now.')))
        result = hook.verdict(event)
        self.assertIn(f'`git show {head.strip()}` in {self.repo.resolve()}', result['reason'])

    def test_a_legacy_checked_list_does_not_suppress_a_new_check(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        key = hook.change_key(self.repo.resolve())[1]
        (self.dir / 'state').mkdir()
        hook.state_file('s1').write_text(json.dumps({'root': str(self.repo.resolve()), 'checked': [key]}))
        result = self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')), said('Done.'))
        self.assertEqual(result['decision'], 'deny')

    def test_a_check_abandoned_by_a_new_prompt_is_replaced(self):
        self.edit_and_claim()
        (self.repo / 'a.py').write_text('x = 4\n')
        result = self.stop(prompt('also rename x'), tool('Edit', file_path=str(self.repo / 'a.py')), said('Done.'))
        self.assertIn('also rename x', result['reason'])

    def test_a_turn_with_a_background_agent_still_running_is_not_finished(self):
        (self.repo / 'a.py').write_text('x = 2\n')
        launch = {'type': 'user', 'timestamp': '2999-01-01T00:00:00Z', 'message': {'role': 'user', 'content': [
            {'type': 'tool_result', 'tool_use_id': 't9', 'content': 'Async agent launched successfully.\nagentId: a1'}]}}
        # Running while the hook still remembers the launch.
        with unittest.mock.patch.object(hook.turns, 'still_running',
                                        side_effect=lambda launched, finished: {'t9'} if launched else set()):
            self.assertIsNone(self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')), launch,
                                        said('Done, the reviewer is running.')))
            # A prompt queued while the agent runs does not forget the launch.
            self.transcript.unlink()
            self.assertIsNone(self.stop(prompt(), tool('Edit', file_path=str(self.repo / 'a.py')), launch,
                                        prompt('and the import button'), tool('Edit', file_path=str(self.repo / 'a.py')),
                                        said('Done.')))


if __name__ == '__main__':
    unittest.main()
