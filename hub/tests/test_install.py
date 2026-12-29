"""install.py and check.py against a temporary home and a temporary copy of the hub.

Only tracked templates are read from the checkout; registry, prompts and machine
state (PATH, real home) never leak in.
"""
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

CHECKOUT = Path(__file__).resolve().parents[2]

REGISTRY = '''
[[clients]]
name = "claude"
detect = ["~/.claude"]
profiles = ["~/.claude"]
rules = "CLAUDE.md"
rules_mode = "link"
account_env = "CLAUDE_CONFIG_DIR"
account_command = "claude"
history = ["projects"]
account_links = ["agents", "CLAUDE.md", "projects", "settings.json", "skills"]
local_shared = ["settings.json", "settings.local.json"]
separate = []
{claude_hooks}

[[clients]]
name = "codex"
detect = ["~/.codex"]
profiles = ["~/.codex"]
rules = "AGENTS.md"
rules_mode = "link"
account_command = "codex"
account_links = ["agents", "hooks.json", "prompts"]
local_shared = ["hooks.json", "prompts", "rules"]
separate = []
shared_config = ["model", "plugins", "tui.nux"]
{codex_hooks}

[[clients]]
name = "cursor"
detect = ["~/.cursor"]
profiles = ["~/.cursor"]
rules = "rules/global.mdc"
rules_mode = "render"
separate = []

[[clients]]
name = "aider"
detect = ["~/.aider.conf.yml"]
profiles = ["~"]
rules = ".aider.conf.yml"
rules_mode = "merge"
separate = []
'''


def make_hub(home, claude_hooks='', codex_hooks=''):
    """A copy of the tracked hub files at home/.agents, with a test registry."""
    hub = home / '.agents'
    hub.mkdir()
    for name in ('install.py', 'check.py', 'AGENTS.md', 'selected-skills.json', '.gitignore'):
        shutil.copy(CHECKOUT / name, hub / name)
    for folder in ('integrations', 'agents'):
        shutil.copytree(CHECKOUT / folder, hub / folder)
    for name in ('sample-backend', 'sample-rust', 'sample-rails'):  # the hub ships no agents; the wiring still works
        (hub / 'agents' / f'{name}.md').write_text(f'---\nname: {name}\ndescription: A sample {name} agent.\n---\n\nDo the work.\n')
    # Commands linked to another checkout stay links (dangling here), as on a machine without it.
    shutil.copytree(CHECKOUT / 'commands', hub / 'commands', symlinks=True)
    (hub / 'hub').mkdir()
    shutil.copy(CHECKOUT / 'hub/agents-hub', hub / 'hub/agents-hub')
    shutil.copytree(CHECKOUT / 'hub/agents_hub', hub / 'hub/agents_hub',
                    ignore=shutil.ignore_patterns('__pycache__'))
    for skill in json.loads((hub / 'selected-skills.json').read_text())['skills']:
        (hub / 'skills' / skill).mkdir(parents=True)
        (hub / 'skills' / skill / 'SKILL.md').write_text(f'---\nname: {skill}\n---\n')
    # A repo, so check.py's git-ignore lookups (downloaded third-party skills) work as in the checkout.
    subprocess.run(['git', 'init', '-q'], cwd=hub, check=True)
    (hub / 'registry.toml').write_text(REGISTRY.format(claude_hooks=claude_hooks, codex_hooks=codex_hooks))
    return hub


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def install(hub, home, *extra):
    # A bare PATH: no client is detected through a command this machine happens to have.
    return subprocess.run([sys.executable, str(hub / 'install.py'), '--home', str(home), *extra],
                          capture_output=True, text=True, env={**os.environ, 'PATH': '/usr/bin:/bin'})


class HubCase(unittest.TestCase):
    hooks = {}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name).resolve()
        for folder in ('.claude', '.claude1', '.codex', '.cursor/rules'):
            (self.home / folder).mkdir(parents=True)
        self.hub = make_hub(self.home, **self.hooks)
        self.module = load(self.hub / 'install.py', 'agents_install')
        self.check = load(self.hub / 'check.py', 'agents_check')
        self.installer = self.module.Installer(self.home, dry_run=False, host=False)
        self.check.WARNINGS.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def settings(self, profile='.claude', name='settings.json'):
        return json.loads((self.home / profile / name).read_text())


class InstallTests(HubCase):
    def test_relay_is_linked_onto_path_when_the_hub_has_it(self):
        self.assertFalse(install(self.hub, self.home).returncode)
        self.assertFalse((self.home / '.local/bin/relay').is_symlink(), 'no relay in the hub, no dangling link')

        wrapper = self.hub / 'relay/bin/relay'
        wrapper.parent.mkdir(parents=True)
        shutil.copy(CHECKOUT / 'relay/bin/relay', wrapper)
        self.assertFalse(install(self.hub, self.home).returncode)

        self.assertEqual((self.home / '.local/bin/relay').resolve(), wrapper)

    def test_the_relay_link_points_relay_home_at_its_checkout_unless_already_set(self):
        wrapper = self.hub / 'relay/bin/relay'
        wrapper.parent.mkdir(parents=True)
        shutil.copy(CHECKOUT / 'relay/bin/relay', wrapper)
        cli = self.hub / 'relay/dist/src/cli.js'
        cli.parent.mkdir(parents=True)
        cli.write_text('console.log(process.env.RELAY_HOME)\n')
        install(self.hub, self.home)
        link = self.home / '.local/bin/relay'
        environment = {k: v for k, v in os.environ.items() if k != 'RELAY_HOME'}

        unset = subprocess.run([str(link)], cwd=self.home, env=environment, capture_output=True, text=True)
        kept = subprocess.run([str(link)], cwd=self.home, env={**environment, 'RELAY_HOME': '/elsewhere'},
                              capture_output=True, text=True)

        self.assertEqual(unset.stdout.strip(), str((self.hub / 'relay').resolve()), unset.stderr)
        self.assertEqual(kept.stdout.strip(), '/elsewhere')

    def test_first_run_wires_everything_and_a_second_run_changes_nothing(self):
        first = install(self.hub, self.home)
        second = install(self.hub, self.home)

        self.assertEqual((first.returncode, second.returncode), (0, 0), first.stdout)
        self.assertEqual((self.home / '.claude/CLAUDE.md').resolve(), self.hub / 'AGENTS.md')
        self.assertEqual((self.home / '.claude/agents').resolve(), self.hub / 'agents')
        self.assertEqual((self.home / '.claude/commands/general-review.md').resolve(),
                         self.hub / 'commands/general-review.md')
        codex_agent = tomllib.loads((self.home / '.codex/agents/sample-backend.toml').read_text())
        self.assertEqual(codex_agent['name'], 'sample-backend')
        hooks = self.settings()['hooks']['SessionStart']
        self.assertEqual([h['command'] for g in hooks for h in g['hooks']],
                         [f'{self.hub}/hub/agents-hub memory provision'])
        self.assertIn('Changed: 0', second.stdout)
        self.check.check_clients(self.home, self.hub)  # check.py accepts what install.py wrote

    def test_links_are_relative_and_old_full_path_links_are_rewritten_in_place(self):
        install(self.hub, self.home)
        rules = self.home / '.claude/CLAUDE.md'
        rules.unlink()
        rules.symlink_to(self.hub / 'AGENTS.md')  # an older install wrote full paths

        install(self.hub, self.home)

        for link, target in ((rules, 'AGENTS.md'), (self.home / '.codex/skills', 'skills')):
            self.assertFalse(os.path.isabs(os.readlink(link)), link)
            self.assertEqual(link.resolve(), (self.hub / target).resolve())

    def test_dry_run_changes_nothing(self):
        result = install(self.hub, self.home, '--dry-run')

        self.assertIn('Would change:', result.stdout)
        self.assertFalse((self.home / '.claude/CLAUDE.md').exists())

    def test_real_files_in_the_way_are_reported_and_kept(self):
        (self.home / '.claude/CLAUDE.md').write_text('my own rules')
        (self.home / '.claude/agents').mkdir()
        (self.home / '.claude/commands').mkdir()
        (self.home / '.claude/commands/general-review.md').write_text('mine')

        result = install(self.hub, self.home)

        self.assertEqual(result.returncode, 1)
        for path in ('.claude/CLAUDE.md exists and is not a link', '.claude/agents exists and is not a link',
                     'general-review.md exists and is not a link'):
            self.assertIn(path, result.stdout)
        self.assertEqual((self.home / '.claude/CLAUDE.md').read_text(), 'my own rules')
        self.assertFalse((self.home / '.claude/agents').is_symlink())

    def test_a_command_linked_outside_the_hub_is_reached_through_the_hub(self):
        outside = self.home / 'project/pin.md'
        outside.parent.mkdir()
        outside.write_text('pin')
        (self.hub / 'commands/pin.md').symlink_to(outside)
        link = self.home / '.claude/commands/pin.md'
        link.parent.mkdir()
        link.symlink_to(outside)  # hand-made link straight to the other checkout

        result = install(self.hub, self.home)

        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(os.readlink(link), '../../.agents/commands/pin.md')
        self.assertEqual(link.read_text(), 'pin')

    def test_a_command_whose_target_is_missing_is_skipped_with_a_note(self):
        (self.hub / 'commands/gone.md').symlink_to(self.home / 'missing/gone.md')

        result = install(self.hub, self.home)

        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn('which is missing here; skipped', result.stdout)
        self.assertFalse((self.home / '.claude/commands/gone.md').is_symlink())
        self.check.check_clients(self.home, self.hub)

    def test_an_old_symlinked_cursor_rule_is_replaced_without_touching_the_template(self):
        template = self.hub / 'integrations/cursor.mdc'
        before = template.read_text()
        (self.home / '.cursor/rules/global.mdc').symlink_to(template)

        install(self.hub, self.home)

        rule = self.home / '.cursor/rules/global.mdc'
        self.assertFalse(rule.is_symlink())
        self.assertEqual(template.read_text(), before)


class OwnershipTests(HubCase):
    def test_a_file_without_the_marker_is_never_replaced(self):
        custom = self.home / 'unit.timer'
        custom.write_text('my own timer')

        written = self.installer.write_owned(custom, f'# {self.module.MARKER}\nnew')

        self.assertFalse(written)
        self.assertEqual(custom.read_text(), 'my own timer')
        self.assertTrue(self.installer.conflicts)

    def test_a_link_to_someone_elses_file_is_never_replaced(self):
        theirs = self.home / 'their-rule.mdc'
        theirs.write_text('theirs')
        rule = self.home / 'global.mdc'
        rule.symlink_to(theirs)

        self.assertFalse(self.installer.write_owned(rule, 'ours', replaceable_link=self.home / 'template.mdc'))
        self.assertTrue(rule.is_symlink())
        self.assertEqual(theirs.read_text(), 'theirs')

    def test_a_file_with_the_marker_is_updated(self):
        owned = self.home / 'unit.timer'
        owned.write_text(f'# {self.module.MARKER}\nold')

        self.assertTrue(self.installer.write_owned(owned, f'# {self.module.MARKER}\nnew'))
        self.assertIn('new', owned.read_text())

    def test_only_the_hubs_own_provision_hook_is_replaced_atomically_through_a_link(self):
        real = self.home / 'dotfiles/settings.json'
        real.parent.mkdir()
        foreign = {'type': 'command', 'command': '/usr/local/bin/custom-tool memory provision --audit'}
        wrapped = {'type': 'command', 'command': '/usr/local/bin/audit-wrapper /x/agents-hub memory provision'}
        lookalike = {'type': 'command', 'command': '/usr/local/bin/custom-agents-hub memory provision'}
        old = {'type': 'command', 'command': '/old/python3.12 /x/.agents/hub/agents-hub memory provision'}
        real.write_text(json.dumps({'hooks': {'SessionStart': [{'hooks': [foreign, wrapped, lookalike, old]}]}}))
        (self.home / '.claude/settings.json').symlink_to(real)
        inode = real.stat().st_ino

        self.installer.run()

        self.assertTrue((self.home / '.claude/settings.json').is_symlink())
        self.assertNotEqual(real.stat().st_ino, inode)  # a new file renamed into place, not rewritten
        commands = [h['command'] for g in self.settings()['hooks']['SessionStart'] for h in g['hooks']]
        self.assertEqual(commands, [foreign['command'], wrapped['command'], lookalike['command'],
                                    f'{self.hub}/hub/agents-hub memory provision'])

    def test_codex_agents_replace_only_marked_or_equivalent_files_and_drop_stale_ones(self):
        folder = self.home / '.codex/agents'
        folder.mkdir()
        source = self.hub / 'agents/sample-rust.md'
        equivalent = self.module.wiring.codex_agent(source).split('\n', 1)[1]  # same content, no marker
        (folder / 'sample-rust.toml').write_text(equivalent)
        (folder / 'sample-rails.toml').write_text('name = "hand edited"\n')
        (folder / 'retired.toml').write_text(f'# {self.module.MARKER}\nname = "retired"\n')
        (folder / 'personal.toml').write_text('name = "personal"\n')

        self.installer.codex_agents(folder)

        self.assertIn(self.module.MARKER, (folder / 'sample-rust.toml').read_text())
        self.assertEqual((folder / 'sample-rails.toml').read_text(), 'name = "hand edited"\n')
        self.assertEqual(len(self.installer.conflicts), 1, self.installer.conflicts)
        self.assertFalse((folder / 'retired.toml').exists())
        self.assertTrue((folder / 'personal.toml').exists())

    def test_agent_text_survives_toml_escaping(self):
        tricky = 'quote " backslash \\ triple """ tab\t del\x7f bell\x07 emoji 🤖 \'single\''
        agent = self.hub / 'agents/tricky.md'
        agent.write_text(f'---\nname: tricky\ndescription: "says \\"hi\\": now"\n---\n\n{tricky}\n')

        parsed = tomllib.loads(self.module.wiring.codex_agent(agent))

        self.assertEqual((parsed['description'], parsed['developer_instructions']), ('says "hi": now', tricky))


class MergeCheckTests(HubCase):
    def test_the_rules_path_counts_only_inside_the_parsed_list(self):
        wiring = self.module.wiring
        agents_md = self.hub / 'AGENTS.md'
        aider, cont = self.home / '.aider.conf.yml', self.home / 'config.yaml'
        aider.write_text(f'# read: [{agents_md}]\nread: [other.md]\n')
        cont.write_text(f'name: x\n# {agents_md}\nrules:\n  - name: Shared agent rules\n    rule: Read {agents_md}.\n')

        self.assertFalse(wiring.merged_reference('aider', aider, agents_md))
        self.assertTrue(wiring.merged_reference('continue', cont, agents_md))
        with mock.patch.dict(sys.modules, {'yaml': None}):
            self.assertIsNone(wiring.merged_reference('aider', aider, agents_md))

    def test_a_cursor_rule_needs_the_marker_and_the_reference_line(self):
        template = self.hub / 'integrations/cursor.mdc'
        rule = self.home / 'global.mdc'
        rendered = self.module.wiring.render(template, self.hub / 'AGENTS.md')
        rule.write_text(rendered.replace(self.module.MARKER, 'hand written'))

        self.assertFalse(self.module.wiring.rendered_reference(rule, template, self.hub / 'AGENTS.md'))
        rule.write_text(rendered)
        self.assertTrue(self.module.wiring.rendered_reference(rule, template, self.hub / 'AGENTS.md'))


def model_hooks(client):
    """This checkout's own registry lines for the model guard hooks of one client."""
    registry = tomllib.loads((CHECKOUT / 'registry.toml').read_text())
    hooks = next(c for c in registry['clients'] if c['name'] == client)['hooks']
    wanted = [h for h in hooks if h['name'].startswith('model-')]
    rows = ', '.join('{ ' + ', '.join(f'{k} = {json.dumps(v)}' for k, v in h.items()) + ' }' for h in wanted)
    return f'hooks = [{rows}]'


class ModelGuardWiringTests(HubCase):
    hooks = {'claude_hooks': model_hooks('claude'), 'codex_hooks': model_hooks('codex')}

    def test_both_clients_get_the_guard_and_the_notice(self):
        self.installer.run()

        for client, profile, name in (('claude', '.claude', 'settings.json'), ('codex', '.codex', 'hooks.json')):
            hooks = self.settings(profile, name)['hooks']
            wired = [h['command'].removeprefix(f'{self.hub}/hooks/adapters/run.py {client} ')
                     for event in ('PreToolUse', 'SessionStart') for group in hooks[event] for h in group['hooks']]
            self.assertLessEqual({'model-guard --fail-closed', 'model-guard-run', 'model-notice --timeout 10'},
                                 {w for w in wired}, (client, wired))


class HookTests(HubCase):
    hooks = {'claude_hooks': 'hooks = [{ name = "completion-check", event = "Stop", kind = "prompt", matcher = "" },'
                             ' { name = "guard", event = "PreToolUse", kind = "command", matcher = "Bash",'
                             ' fail_closed = true }]',
             'codex_hooks': 'hooks = [{ name = "completion-check", event = "Stop", kind = "command", matcher = "" }]'}

    def setUp(self):
        super().setUp()
        prompts = self.hub / 'hooks/prompts'
        prompts.mkdir(parents=True)
        (prompts / 'completion-check.md').write_text('status: Checking...\nmodel: claude-sonnet-5\n\nCheck the turn.\n')
        legacy = {'type': 'agent', 'prompt': 'Intro.\n\nYou are a READ-ONLY completion checker for the turn.'}
        self.foreign = {'type': 'command', 'command': 'say done'}
        stale = {'type': 'command', 'command': f'{self.hub}/hooks/adapters/run.py claude retired'}
        (self.home / '.claude/settings.json').write_text(json.dumps(
            {'model': 'x', 'hooks': {'Stop': [{'hooks': [legacy, self.foreign, stale]}]}}))

    def test_owned_hooks_are_written_legacy_and_stale_ones_replaced_and_others_kept(self):
        self.installer.run()

        stop = [h for g in self.settings()['hooks']['Stop'] for h in g['hooks']]
        self.assertEqual(stop, [self.foreign, {
            'type': 'agent', 'prompt': '<!-- agents-hub hook: completion-check -->\nCheck the turn.\n',
            'timeout': 240, 'model': 'claude-sonnet-5', 'statusMessage': 'Checking...'}])
        self.assertEqual(self.settings()['hooks']['PreToolUse'], [{'matcher': 'Bash', 'hooks': [
            {'type': 'command', 'command': f'{self.hub}/hooks/adapters/run.py claude guard --fail-closed'}]}])
        self.assertEqual(self.settings('.codex', 'hooks.json')['hooks']['Stop'][0]['hooks'][0]['command'],
                         f'{self.hub}/hooks/adapters/run.py codex completion-check')
        self.assertTrue(any('replaced the previous unmarked completion-check' in c for c in self.installer.changes))
        self.assertTrue(any('removed hook retired' in c for c in self.installer.changes))
        self.assertTrue(any('left alone Stop command hook' in n and 'say done' in n for n in self.installer.notes))
        rerun = self.module.Installer(self.home, dry_run=False, host=False)
        rerun.run()
        self.assertEqual(rerun.changes, [])
        self.check.check_clients(self.home, self.hub)

    def test_check_rejects_a_hook_under_the_wrong_matcher(self):
        self.installer.run()
        settings = self.settings()
        settings['hooks']['PreToolUse'][0]['matcher'] = 'Edit'
        (self.home / '.claude/settings.json').write_text(json.dumps(settings))

        with self.assertRaisesRegex(AssertionError, 'does not run hook guard on PreToolUse/Bash'):
            self.check.check_clients(self.home, self.hub)


class PermissionTests(HubCase):
    def set_permissions(self, *rules):
        registry = (self.hub / 'registry.toml').read_text().split('\n[permissions]')[0]
        (self.hub / 'registry.toml').write_text(registry + '\n[permissions]\nclaude = ' + json.dumps(list(rules)) + '\n')

    def allow(self):
        return self.settings()['permissions']['allow']

    def rerun(self):
        installer = self.module.Installer(self.home, dry_run=False, host=False)
        installer.run()
        return installer

    def test_rules_merge_into_empty_settings_and_a_second_run_changes_nothing(self):
        self.set_permissions('Bash(git status:*)', 'Bash(npm test:*)')
        self.installer.run()

        self.assertEqual(self.allow(), ['Bash(git status:*)', 'Bash(npm test:*)'])
        self.check.check_clients(self.home, self.hub)
        self.assertEqual(self.rerun().changes, [])

    def test_user_rules_and_other_settings_are_kept(self):
        (self.home / '.claude/settings.json').write_text(json.dumps(
            {'model': 'x', 'permissions': {'allow': ['Bash(make:*)'], 'deny': ['Bash(rm:*)']}}))
        self.set_permissions('Bash(git status:*)')
        self.installer.run()

        self.assertEqual(self.settings()['model'], 'x')
        self.assertEqual(self.settings()['permissions'], {'allow': ['Bash(make:*)', 'Bash(git status:*)'],
                                                          'deny': ['Bash(rm:*)']})

    def test_a_rule_dropped_from_the_registry_leaves_settings_but_user_rules_stay(self):
        (self.home / '.claude/settings.json').write_text(json.dumps(
            {'permissions': {'allow': ['Bash(make:*)', 'Bash(npm test:*)']}}))
        self.set_permissions('Bash(git status:*)', 'Bash(git diff:*)', 'Bash(npm test:*)')
        self.installer.run()
        self.set_permissions('Bash(git diff:*)')

        changes = self.rerun().changes
        self.assertEqual(self.allow(), ['Bash(make:*)', 'Bash(npm test:*)', 'Bash(git diff:*)'])
        self.assertTrue(any('removed allow Bash(git status:*)' in c for c in changes))
        self.check.check_clients(self.home, self.hub)

    def test_check_fails_when_a_rule_is_missing(self):
        self.set_permissions('Bash(git status:*)')
        self.installer.run()
        settings = self.settings()
        settings['permissions']['allow'] = []
        (self.home / '.claude/settings.json').write_text(json.dumps(settings))

        with self.assertRaisesRegex(AssertionError, 'lacks Bash\\(git status:\\*\\)'):
            self.check.check_clients(self.home, self.hub)

    def test_check_fails_while_any_login_still_registers_ponytail(self):
        (self.home / '.codex1').mkdir()
        (self.hub / 'accounts.toml').write_text('[[accounts]]\nclient = "codex"\nalias = "x1"\ndir = "~/.codex1"\n')
        install(self.hub, self.home, '--running-ok')
        (self.home / '.codex1/AGENTS.md').symlink_to(self.hub / 'AGENTS.md')  # the test registry links no rules
        self.check.check_clients(self.home, self.hub)

        extra = self.home / '.codex1/config.toml'
        clean = extra.read_text() if extra.exists() else ''
        extra.write_text(clean + '\n[plugins."ponytail@ponytail"]\nenabled = true\n')
        with self.assertRaisesRegex(AssertionError, 'codex1/config.toml still registers .*\\(ponytail@ponytail\\)'):
            self.check.check_clients(self.home, self.hub)
        extra.write_text(clean)

        primary = self.home / '.codex/config.toml'
        clean = primary.read_text() if primary.exists() else ''
        primary.write_text(clean + '\n[plugins."ponytail@ponytail"]\nenabled = true\n')
        with self.assertRaisesRegex(AssertionError, '\\.codex/config.toml still registers .*\\(ponytail@ponytail\\)'):
            self.check.check_clients(self.home, self.hub)
        primary.write_text(clean)

        settings = self.settings()
        settings['enabledPlugins'] = {'ponytail@ponytail': True}
        settings['extraKnownMarketplaces'] = {'ponytail': {}}
        (self.home / '.claude/settings.json').write_text(json.dumps(settings))
        with self.assertRaisesRegex(AssertionError, 'settings.json still registers .*\\(ponytail@ponytail, ponytail\\)'):
            self.check.check_clients(self.home, self.hub)


class McpTests(HubCase):
    EXT = {'type': 'stdio', 'command': 'npx', 'args': ['-y', '@playwright/mcp@latest', '--extension'],
           'env': {}, 'env_vars': ['TOKEN']}

    def set_servers(self, **servers):
        (self.hub / 'mcp').mkdir(exist_ok=True)
        (self.hub / 'mcp/servers.json').write_text(json.dumps({'mcpServers': servers}))

    def claude_json(self, folder='', **config):
        path = self.home / folder / '.claude.json'
        if config:
            path.write_text(json.dumps(config))
        return json.loads(path.read_text())

    def rerun(self):
        installer = self.module.Installer(self.home, dry_run=False, host=False)
        installer.run()
        return installer

    def test_servers_are_added_project_servers_kept_and_a_second_run_changes_nothing(self):
        project = {'/p': {'mcpServers': {'local': {'command': 'x'}}}}
        self.claude_json(projects=project, userID='u')
        self.set_servers(**{'playwright-extension': self.EXT})
        self.installer.run()

        config = self.claude_json()
        self.assertEqual(config['mcpServers']['playwright-extension'],
                         {k: v for k, v in self.EXT.items() if k != 'env_vars'})
        self.assertEqual((config['projects'], config['userID']), (project, 'u'))
        self.assertEqual(tomllib.loads((self.home / '.codex/config.toml').read_text())['mcp_servers'],
                         {'playwright-extension': {k: v for k, v in self.EXT.items() if k not in ('type', 'env')}})
        self.assertEqual(self.rerun().changes, [])

    def test_owned_servers_are_updated_and_removed_but_user_servers_stay(self):
        mine = {'type': 'stdio', 'command': 'mine', 'args': [], 'env': {}}
        self.claude_json(mcpServers={'mine': mine, 'same': {'command': 'same'}})
        self.set_servers(a={'command': 'a1'}, same={'command': 'same'})
        self.installer.run()
        self.assertEqual(self.claude_json()['mcpServers']['a']['command'], 'a1')

        self.set_servers(a={'command': 'a2'}, b={'command': 'b'})
        self.rerun()
        config = self.claude_json()
        self.assertEqual(config['mcpServers']['a']['command'], 'a2')
        config['mcpServers']['b']['args'] = ['edited']
        (self.home / '.claude.json').write_text(json.dumps(config))

        self.set_servers()
        changes = self.rerun().changes
        self.assertEqual(sorted(self.claude_json()['mcpServers']), ['b', 'mine', 'same'])
        self.assertEqual(self.claude_json()['mcpServers']['mine'], mine)
        self.assertTrue(any('removed MCP server a ' in c for c in changes), changes)

    def test_a_different_server_under_a_hub_name_is_a_conflict_and_is_kept(self):
        self.claude_json(mcpServers={'a': {'command': 'user'}})
        self.set_servers(a={'command': 'hub'})
        result = install(self.hub, self.home)

        self.assertEqual(result.returncode, 1)
        self.assertIn('MCP server a differs from mcp/servers.json', result.stdout)
        self.assertEqual(self.claude_json()['mcpServers'], {'a': {'command': 'user'}})

    def test_a_plain_hand_added_playwright_ext_is_replaced_and_any_other_is_noted(self):
        legacy = {'type': 'stdio', 'command': 'npx', 'args': ['@playwright/mcp@latest', '--extension'], 'env': {}}
        self.claude_json(mcpServers={'playwright-ext': legacy})
        self.claude_json('.claude1', mcpServers={'playwright-ext': {**legacy, 'args': ['--other']}})
        (self.hub / 'accounts.toml').write_text('[[accounts]]\nclient = "claude"\nalias = "c1"\ndir = "~/.claude1"\n')
        self.set_servers(**{'playwright-extension': self.EXT})
        self.installer.run()

        self.assertEqual(list(self.claude_json()['mcpServers']), ['playwright-extension'])
        self.assertIn('replaced hand-added MCP server playwright-ext with playwright-extension',
                      ' '.join(self.installer.changes))
        extra = self.claude_json('.claude1')['mcpServers']
        self.assertEqual(sorted(extra), ['playwright-ext', 'playwright-extension'])
        self.assertTrue(any('left hand-added MCP server playwright-ext' in n for n in self.installer.notes))
        self.assertTrue((self.home / '.claude1' / self.module.MCP_STATE).exists())

    def test_codex_playwright_extension_in_the_older_env_form_is_adopted_keeping_tool_approvals(self):
        config = self.home / '.codex/config.toml'
        config.write_text('[mcp_servers.playwright-extension]\ncommand = "npx"\nargs = ["@playwright/mcp@latest"]\n'
                          'env = { PLAYWRIGHT_MCP_EXTENSION = "true" }\nenv_vars = ["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]\n\n'
                          '[mcp_servers.playwright-extension.tools.click]\napproval_mode = "approve"\n')
        self.set_servers(**{'playwright-extension': self.EXT})
        self.installer.run()

        self.assertEqual(self.installer.conflicts, [])
        self.assertIn('replaced hand-added MCP server playwright-extension (older form)',
                      ' '.join(self.installer.changes))
        self.assertEqual(tomllib.loads(config.read_text())['mcp_servers']['playwright-extension'],
                         {'command': 'npx', 'args': self.EXT['args'], 'env_vars': ['TOKEN'],
                          'tools': {'click': {'approval_mode': 'approve'}}})
        self.assertEqual(self.rerun().changes, [])

    def test_legacy_servers_with_any_setting_of_their_own_are_kept(self):
        config = self.home / '.codex/config.toml'
        text = ('[mcp_servers.playwright-extension]\ncommand = "npx"\nargs = ["@playwright/mcp@latest"]\n'
                'env = { PLAYWRIGHT_MCP_EXTENSION = "true" }\nenabled = false\nstartup_timeout_sec = 60\n')
        config.write_text(text)
        ext = {'type': 'stdio', 'command': 'npx', 'args': ['@playwright/mcp@latest', '--extension'],
               'env': {'FOO': 'bar'}}
        self.claude_json(mcpServers={'playwright-ext': ext})
        self.set_servers(**{'playwright-extension': self.EXT})
        self.installer.run()

        self.assertEqual(config.read_text(), text)
        self.assertTrue(any('playwright-extension differs' in c for c in self.installer.conflicts))
        self.assertEqual(self.claude_json()['mcpServers']['playwright-ext'], ext)
        self.assertTrue(any('left hand-added MCP server playwright-ext' in n for n in self.installer.notes))

    def test_an_owned_server_edited_by_hand_stays_owned_until_it_matches_again(self):
        self.set_servers(a={'command': 'a1'})
        self.installer.run()
        state = self.home / '.claude' / self.module.MCP_STATE
        config = self.claude_json()
        written = dict(config['mcpServers']['a'])
        config['mcpServers']['a']['args'] = ['edited']
        (self.home / '.claude.json').write_text(json.dumps(config))

        result = install(self.hub, self.home)
        self.assertEqual(result.returncode, 1)
        self.assertIn('MCP server a was changed by hand', result.stdout)
        self.assertIn('a', json.loads(state.read_text())['servers'])

        config['mcpServers']['a'] = written
        (self.home / '.claude.json').write_text(json.dumps(config))
        self.assertEqual(self.rerun().changes, [])
        self.set_servers(a={'command': 'a2'})
        installer = self.rerun()
        self.assertEqual((installer.conflicts, self.claude_json()['mcpServers']['a']['command']), ([], 'a2'))
        self.set_servers()
        self.rerun()
        self.assertNotIn('a', self.claude_json()['mcpServers'])

    def test_the_shipped_servers_reach_every_codex_login_and_keep_identical_hand_added_ones(self):
        shutil.copytree(CHECKOUT / 'mcp', self.hub / 'mcp')
        (self.home / '.codex1').mkdir()
        (self.hub / 'accounts.toml').write_text('[[accounts]]\nclient = "codex"\nalias = "x1"\ndir = "~/.codex1"\n')
        hand_added = '[mcp_servers.playwright]\ncommand = "npx"\nargs = ["@playwright/mcp@latest"]\n'
        (self.home / '.codex/config.toml').write_text(hand_added)
        self.installer.run()

        self.assertEqual(self.installer.conflicts, [])
        for login in ('.codex', '.codex1'):
            servers = tomllib.loads((self.home / login / 'config.toml').read_text())['mcp_servers']
            self.assertEqual(servers['playwright'], {'command': 'npx', 'args': ['@playwright/mcp@latest']})
            self.assertIn('playwright-extension', servers)
        self.assertTrue((self.home / '.codex/config.toml').read_text().startswith(hand_added))
        self.assertEqual(sorted(self.claude_json()['mcpServers']), ['playwright-extension'])
        self.assertEqual(self.rerun().changes, [])
        self.check.check_mcp(self.home, self.hub, 'codex', self.home / '.codex', [self.home / '.codex1'])

    def test_check_needs_every_hub_server_as_written_but_ignores_user_servers(self):
        (self.home / '.claude1').mkdir(exist_ok=True)
        (self.hub / 'accounts.toml').write_text('[[accounts]]\nclient = "claude"\nalias = "c1"\ndir = "~/.claude1"\n')
        self.claude_json(mcpServers={'mine': {'command': 'mine'}})
        self.set_servers(a={'command': 'a1'})
        self.installer.run()
        self.check.check_clients(self.home, self.hub)

        config = self.claude_json('.claude1')
        config['mcpServers']['a']['args'] = ['edited']
        (self.home / '.claude1/.claude.json').write_text(json.dumps(config))
        with self.assertRaisesRegex(AssertionError, 'MCP server a in .*claude1/.claude.json differs'):
            self.check.check_clients(self.home, self.hub)
        del config['mcpServers']['a']
        (self.home / '.claude1/.claude.json').write_text(json.dumps(config))
        with self.assertRaisesRegex(AssertionError, 'lacks MCP server a'):
            self.check.check_clients(self.home, self.hub)

    def test_codex_edits_keep_the_rest_of_config_toml_and_tool_approvals(self):
        config = self.home / '.codex/config.toml'
        config.write_text('model = "x"  # keep\n\n[mcp_servers.a]\ncommand = "a1"\n\n'
                          '[mcp_servers.a.tools.click]\napproval_mode = "approve"\n\n[other]\nk = 1\n')
        (self.home / '.codex' / self.module.MCP_STATE).write_text(json.dumps(
            {'servers': {'a': {'command': 'a1', 'args': [], 'env': {}, 'env_vars': []}}}))
        self.set_servers(a={'command': 'a2'})
        self.installer.run()

        text = config.read_text()
        self.assertIn('model = "x"  # keep\n', text)
        self.assertEqual(tomllib.loads(text)['mcp_servers']['a'],
                         {'command': 'a2', 'tools': {'click': {'approval_mode': 'approve'}}})
        self.assertEqual(tomllib.loads(text)['other'], {'k': 1})

        self.set_servers()
        self.rerun()
        self.assertEqual(tomllib.loads(config.read_text()), {'model': 'x', 'other': {'k': 1}})

    def test_a_codex_server_it_cannot_edit_line_by_line_is_a_conflict(self):
        config = self.home / '.codex/config.toml'
        config.write_text('mcp_servers = { a = { command = "a1" } }\n')
        (self.home / '.codex' / self.module.MCP_STATE).write_text(json.dumps(
            {'servers': {'a': {'command': 'a1', 'args': [], 'env': {}, 'env_vars': []}}}))
        self.set_servers(a={'command': 'a2'})
        self.installer.run()

        self.assertTrue(any('cannot set MCP servers' in c for c in self.installer.conflicts))
        self.assertEqual(config.read_text(), 'mcp_servers = { a = { command = "a1" } }\n')


class SchedulerTests(HubCase):
    def setUp(self):
        super().setUp()
        self.installer = self.module.Installer(self.home, dry_run=False, host=True)

    def test_launchd_runs_the_launcher_with_a_path_and_creates_its_log_folder(self):
        with mock.patch.object(self.module.platform, 'system', return_value='Darwin'), \
                mock.patch.object(self.module.subprocess, 'run', return_value=mock.Mock(returncode=0)):
            self.installer.scheduler()

        plist = (self.home / 'Library/LaunchAgents/agents-hub.index.plist').read_text()
        self.assertIn(f'<array>\n    <string>{self.hub}/hub/agents-hub</string>\n    <string>scheduled</string>\n',
                      plist)
        self.assertIn(f'<key>PATH</key>\n    <string>{self.home}/.local/bin:/opt/homebrew/bin:', plist)
        self.assertTrue((self.hub / 'chats').is_dir())

    def test_linux_without_systemctl_falls_back_to_cron_with_a_path(self):
        which = lambda name: None if name == 'systemctl' else f'/usr/bin/{name}'
        run = mock.Mock(return_value=mock.Mock(returncode=1, stdout=''))
        with mock.patch.object(self.module.platform, 'system', return_value='Linux'), \
                mock.patch.object(self.module.shutil, 'which', side_effect=which), \
                mock.patch.object(self.module.subprocess, 'run', run):
            self.installer.scheduler()

        line = run.call_args.kwargs['input']
        self.assertIn(f'PATH={self.home}/.local/bin:', line)
        self.assertIn(f'{self.hub}/hub/agents-hub scheduled # agents-hub scheduled job', line)

    def test_a_stopped_timer_with_unchanged_files_is_started_again(self):
        units = self.home / '.config/systemd/user'
        argv = ['agents-hub', 'scheduled']
        with mock.patch.object(self.module.subprocess, 'run', return_value=mock.Mock(returncode=0)):
            self.installer.systemd(argv)  # writes the unit files
        self.installer.changes.clear()
        with mock.patch.object(self.module.subprocess, 'run', return_value=mock.Mock(returncode=3)):
            self.installer.systemd(argv)

        self.assertIn('Environment="PATH=', (units / 'agents-hub.index.service').read_text())
        self.assertEqual(len(self.installer.changes), 1, self.installer.changes)

    def test_dry_run_creates_no_folders(self):
        dry = self.module.Installer(self.home, dry_run=True, host=True)
        with mock.patch.object(self.module.platform, 'system', return_value='Darwin'), \
                mock.patch.object(self.module.shutil, 'which', return_value='/usr/bin/tmutil'), \
                mock.patch.object(self.module.subprocess, 'run', return_value=mock.Mock(stdout='', returncode=1)):
            dry.scheduler()
            dry.backup_exclusions()

        self.assertFalse((self.hub / 'chats').exists())
        self.assertFalse((self.home / 'Library').exists())


class CheckTests(HubCase):
    def record(self, **fields):
        (self.hub / 'chats').mkdir(exist_ok=True)
        now = datetime.now(timezone.utc).isoformat()
        (self.hub / 'chats/scheduled.json').write_text(json.dumps({'attempted_at': now, 'error': None, **fields}))

    def test_one_busy_run_warns_but_stale_success_or_doctor_problems_fail(self):
        old = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
        self.record(busy=True, succeeded_at=None)
        self.check.check_schedule(self.hub)
        self.assertTrue(any('busy' in w for w in self.check.WARNINGS))

        self.record(busy=True, succeeded_at=old)
        with self.assertRaisesRegex(AssertionError, 'No complete scheduled run'):
            self.check.check_schedule(self.hub)
        self.record(succeeded_at=datetime.now(timezone.utc).isoformat(), doctor_problems=['dangling link: x'])
        with self.assertRaisesRegex(AssertionError, 'dangling link: x'):
            self.check.check_schedule(self.hub)

    def test_a_memory_link_to_another_projects_scope_fails(self):
        repo = self.home / 'repo'
        repo.mkdir()
        folder = self.home / '.claude/projects' / re.sub(r'[^A-Za-z0-9]', '-', str(repo))
        folder.mkdir(parents=True)
        (folder / 's.jsonl').write_text(json.dumps({'cwd': str(repo)}) + '\n')
        (self.hub / 'memory/scopes/-elsewhere').mkdir(parents=True)
        (folder / 'memory').symlink_to(self.hub / 'memory/scopes/-elsewhere')

        with self.assertRaisesRegex(AssertionError, 'but its project resolves to'):
            self.check.check_memory_links(self.home, self.hub)

    def test_a_memory_link_of_a_deleted_project_is_not_a_mismatch(self):
        repo = self.home / 'gone-repo'
        folder = self.home / '.claude/projects' / re.sub(r'[^A-Za-z0-9]', '-', str(repo))
        folder.mkdir(parents=True)
        (folder / 's.jsonl').write_text(json.dumps({'cwd': str(repo)}) + '\n')
        (self.hub / 'memory/scopes/-elsewhere').mkdir(parents=True)
        (folder / 'memory').symlink_to(self.hub / 'memory/scopes/-elsewhere')

        self.check.check_memory_links(self.home, self.hub)

    def test_install_rewrites_old_full_path_scope_owners_with_a_tilde(self):
        for name, owner in (('-repo', f'{self.home}/repo'), ('-tmp', '/tmp')):
            (self.hub / 'memory/scopes' / name).mkdir(parents=True)
            (self.hub / 'memory/scopes' / name / '.path').write_text(owner + '\n')

        first = install(self.hub, self.home)
        second = install(self.hub, self.home)

        self.assertEqual((self.hub / 'memory/scopes/-repo/.path').read_text(), '~/repo\n')
        self.assertEqual((self.hub / 'memory/scopes/-tmp/.path').read_text(), '/tmp\n')
        self.assertEqual((first.returncode, second.returncode), (0, 0), first.stdout)
        self.assertIn('Changed: 0', second.stdout)

    def test_a_codex_doc_limit_below_agents_md_fails(self):
        install(self.hub, self.home)
        (self.home / '.codex/config.toml').write_text('project_doc_max_bytes = 10\n[x]\nproject_doc_max_bytes = 1_000_000\n')

        with self.assertRaisesRegex(AssertionError, r'project_doc_max_bytes \(10\)'):
            self.check.check_clients(self.home, self.hub)

    def test_an_extra_login_whose_local_shared_entry_leaves_the_hub_fails(self):
        (self.hub / 'accounts.toml').write_text('[[accounts]]\nclient = "claude"\nalias = "c1"\ndir = "~/.claude1"\n')
        install(self.hub, self.home, '--running-ok')  # moves settings.json into local/
        client = self.check.installed_clients(self.home, self.hub)['claude']
        stray = self.home / 'elsewhere.json'
        stray.write_text('{}')
        settings = self.home / '.claude1/settings.json'
        settings.unlink()
        settings.symlink_to(stray)

        with self.assertRaisesRegex(AssertionError, r'\.claude1/settings\.json should link to .*local/claude'):
            self.check.check_local_shared(self.home, self.hub, 'claude', client,
                                          self.home / '.claude', [self.home / '.claude1'])

    def test_a_hub_checkout_that_does_not_ignore_local_fails(self):
        install(self.hub, self.home, '--running-ok')  # creates local/
        subprocess.run(['git', 'init', '-q'], cwd=self.hub, check=True)
        (self.hub / '.gitignore').write_text('backup/\n')

        with self.assertRaisesRegex(AssertionError, 'is not git-ignored'):
            self.check.check_clients(self.home, self.hub)
        (self.hub / '.gitignore').write_text('backup/\nlocal/\n')
        self.check.check_clients(self.home, self.hub)

    def test_repo_only_checks_the_checkout_without_a_provisioned_home(self):
        empty = self.home / 'empty-home'
        empty.mkdir()
        run = lambda: subprocess.run([sys.executable, '-I', str(self.hub / 'check.py'), '--repo-only'],
                                     capture_output=True, text=True, env={**os.environ, 'HOME': str(empty)})

        passed = run()
        skill = json.loads((self.hub / 'selected-skills.json').read_text())['skills'][0]
        shutil.rmtree(self.hub / 'skills' / skill)
        failed = run()

        self.assertEqual(passed.returncode, 0, passed.stdout + passed.stderr)
        self.assertEqual(failed.returncode, 1)
        self.assertIn(f'Selected skills missing: [{skill!r}]', failed.stdout)


class HistoryTests(HubCase):
    def claude_project(self, memory_target=None):
        """~/.claude/projects/-p with a transcript and a memory link (relative unless memory_target)."""
        folder = self.home / '.claude/projects/-p'
        folder.mkdir(parents=True)
        (folder / 's.jsonl').write_text('{"cwd": "/p"}\n')
        scope = self.hub / 'memory/scopes/-p'
        scope.mkdir(parents=True)
        (folder / 'memory').symlink_to(memory_target or os.path.relpath(scope, folder))
        return folder

    def test_chat_history_moves_into_the_hub_and_the_app_keeps_a_relative_link(self):
        self.claude_project()

        first = install(self.hub, self.home, '--running-ok')
        second = install(self.hub, self.home, '--running-ok')

        projects = self.home / '.claude/projects'
        self.assertEqual((first.returncode, second.returncode), (0, 0), first.stdout + first.stderr)
        self.assertEqual(os.readlink(projects), '../.agents/history/claude/projects')
        self.assertEqual((projects / '-p/s.jsonl').read_text(), '{"cwd": "/p"}\n')
        self.assertEqual((projects / '-p/memory').resolve(), self.hub / 'memory/scopes/-p')
        self.assertIn('Changed: 0', second.stdout)
        self.check.check_clients(self.home, self.hub)

    def test_nothing_moves_while_claude_or_codex_is_open(self):
        folder = self.home / '.claude/projects/-p/memory'
        folder.mkdir(parents=True)
        installer = self.module.Installer(self.home, dry_run=False, host=False)

        with mock.patch.object(self.module.memory, 'other_agents_running', return_value=[123]):
            installer.run()

        self.assertFalse((self.home / '.claude/projects').is_symlink())
        self.assertFalse(folder.is_symlink())
        self.assertFalse((self.home / '.claude/settings.json').is_symlink())  # local/ moves wait too
        self.assertEqual(sum('close Claude and Codex' in n for n in installer.notes), 3, installer.notes)

    def test_history_already_in_the_hub_is_a_conflict_and_nothing_moves(self):
        self.claude_project()
        (self.hub / 'history/claude/projects').mkdir(parents=True)
        (self.hub / 'history/claude/projects/other.jsonl').write_text('x')

        result = install(self.hub, self.home, '--running-ok')

        self.assertEqual(result.returncode, 1)
        self.assertIn('already has files', result.stdout)
        self.assertFalse((self.home / '.claude/projects').is_symlink())

    def test_a_history_link_to_the_wrong_place_fails_the_check(self):
        install(self.hub, self.home)
        (self.home / 'elsewhere').mkdir()
        (self.home / '.claude/projects').symlink_to(self.home / 'elsewhere')

        with self.assertRaisesRegex(AssertionError, 'links somewhere else'):
            self.check.check_clients(self.home, self.hub)

    def test_a_failed_move_is_a_conflict_and_the_rest_of_the_install_still_runs(self):
        self.claude_project()
        installer = self.module.Installer(self.home, dry_run=False, host=False, running_ok=True)

        with mock.patch.object(self.module.relocate.os, 'rename', side_effect=OSError(18, 'Cross-device link')):
            installer.run()

        self.assertTrue(any('same disk' in c for c in installer.conflicts), installer.conflicts)
        self.assertFalse((self.home / '.claude/projects').is_symlink())
        self.assertEqual((self.home / '.claude/CLAUDE.md').resolve(), self.hub / 'AGENTS.md')

    def test_history_on_another_disk_is_a_conflict_before_anything_moves(self):
        self.claude_project()
        installer = self.module.Installer(self.home, dry_run=True, host=False, running_ok=True)

        with mock.patch.object(self.module.relocate, 'same_disk', return_value=False):
            installer.run()

        self.assertTrue(any('another disk' in c for c in installer.conflicts), installer.conflicts)
        self.assertFalse(any('move ' in c for c in installer.changes))

    def test_a_full_path_memory_link_spelled_through_a_symlink_becomes_relative(self):
        (self.home / 'hub-link').symlink_to(self.hub)
        folder = self.claude_project(memory_target=self.home / 'hub-link/memory/scopes/-p')

        install(self.hub, self.home, '--running-ok')

        self.assertFalse(os.path.isabs(os.readlink(folder / 'memory')))
        self.assertEqual((folder / 'memory').resolve(), self.hub / 'memory/scopes/-p')

    def test_a_move_stopped_halfway_fails_the_check(self):
        install(self.hub, self.home)
        self.claude_project()
        (self.hub / 'history/claude').mkdir(parents=True)
        os.rename(self.home / '.claude/projects', self.hub / 'history/claude/projects')

        with self.assertRaisesRegex(AssertionError, 'stopped halfway'):
            self.check.check_clients(self.home, self.hub)

    def test_an_account_added_after_the_history_move_links_to_where_the_first_login_link_ends(self):
        self.claude_project()
        install(self.hub, self.home, '--running-ok')
        env = {**os.environ, 'AGENTS_HUB_HOME': str(self.home), 'SHELL': '/bin/zsh'}
        added = subprocess.run([str(self.hub / 'hub/agents-hub'), 'account', 'add', 'claude', 'work'],
                               capture_output=True, text=True, env=env)
        again = install(self.hub, self.home, '--running-ok')

        self.assertEqual(added.returncode, 0, added.stderr)
        self.assertEqual(os.readlink(self.home / '.work/projects'), '../.agents/history/claude/projects')
        self.assertEqual(os.readlink(self.home / '.work/CLAUDE.md'), '../.agents/AGENTS.md')
        self.assertEqual((self.home / '.work/projects/-p/s.jsonl').read_text(), '{"cwd": "/p"}\n')
        self.assertIn('Changed: 0', again.stdout)

    def test_a_looping_history_link_is_a_conflict_not_a_crash(self):
        projects = self.home / '.claude/projects'
        projects.symlink_to('projects')

        result = install(self.hub, self.home, '--dry-run')

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('links somewhere else', result.stdout)

    def test_a_failed_memory_move_is_a_conflict_and_the_rest_of_the_install_still_runs(self):
        (self.home / '.claude/projects/-q/memory').mkdir(parents=True)
        installer = self.module.Installer(self.home, dry_run=False, host=False, running_ok=True)

        with mock.patch.object(self.module.memory.os, 'rename', side_effect=OSError(18, 'Cross-device link')):
            installer.run()

        self.assertTrue(any('moving Claude memory failed' in c for c in installer.conflicts), installer.conflicts)
        self.assertEqual((self.home / '.claude/CLAUDE.md').resolve(), self.hub / 'AGENTS.md')

    def test_memory_on_another_disk_is_a_conflict_before_anything_moves(self):
        (self.home / '.claude/projects/-q/memory').mkdir(parents=True)
        installer = self.module.Installer(self.home, dry_run=True, host=False, running_ok=True)

        with mock.patch.object(self.module.relocate, 'same_disk', return_value=False):
            installer.run()

        self.assertTrue(any('Claude memory folders are on another disk' in c for c in installer.conflicts))

    def test_real_memory_folders_are_adopted_and_full_path_links_become_relative(self):
        old = self.claude_project(memory_target=self.hub / 'memory/scopes/-p')
        fresh = self.home / '.claude/projects/-q/memory'
        fresh.mkdir(parents=True)
        (fresh / 'a.md').write_text('fact')

        result = install(self.hub, self.home, '--running-ok')

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(os.path.isabs(os.readlink(old / 'memory')))
        self.assertEqual((old / 'memory').resolve(), self.hub / 'memory/scopes/-p')
        self.assertFalse(os.path.isabs(os.readlink(fresh)))
        self.assertEqual((self.hub / 'memory/scopes/-q/a.md').read_text(), 'fact')


class TempHomeTest(unittest.TestCase):
    def test_a_temp_home_set_through_HOME_never_touches_the_real_scheduler(self):
        with tempfile.TemporaryDirectory() as home:
            run = subprocess.run([sys.executable, str(CHECKOUT / 'install.py'), '--dry-run', '--home', home],
                                 env={**os.environ, 'HOME': home}, capture_output=True, text=True)
        self.assertNotIn('launchd', run.stdout + run.stderr)
        self.assertIn('Would change', run.stdout)


if __name__ == '__main__':
    unittest.main()
