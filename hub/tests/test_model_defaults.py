"""Each Codex login starts on the newest middle model in its own catalog, and a chosen model stays."""
import json
from pathlib import Path
import shutil
import sys
import tempfile
import tomllib
import unittest

CHECKOUT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(CHECKOUT / 'hub'))
from agents_hub import model_defaults  # noqa: E402

CONFIG = '# mine\nmodel = "gpt-9-astra"\nservice_tier = "fast"\n'


class ModelDefaultTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.hub = self.home / '.agents'
        shutil.copytree(CHECKOUT / 'skills/model-budget', self.hub / 'skills/model-budget',
                        ignore=shutil.ignore_patterns('__pycache__'))
        (self.hub / 'registry.toml').write_text(
            '[[clients]]\nname = "codex"\ndetect = ["~/.codex"]\nprofiles = ["~/.codex"]\nrules = "AGENTS.md"\n'
            'rules_mode = "link"\naccount_command = "codex"\naccount_links = ["prompts"]\n')
        (self.hub / 'accounts.toml').write_text('[[accounts]]\nclient = "codex"\nalias = "codex1"\ndir = "~/.codex1"\n')
        self.first = self.login('.codex', ['gpt-9-sol', 'gpt-8-sol'])
        self.second = self.login('.codex1', ['gpt-8-sol'])

    def login(self, name, offered, config=CONFIG):
        folder = self.home / name
        folder.mkdir()
        (folder / 'config.toml').write_text(config)
        self.offer(folder, offered)
        return folder

    def offer(self, folder, offered):
        listed = [{'slug': slug, 'priority': n, 'visibility': 'list'} for n, slug in enumerate(offered, 1)]
        (folder / 'models_cache.json').write_text(json.dumps({'models': listed}))

    def model(self, folder):
        return tomllib.loads((folder / 'config.toml').read_text())['model']

    def refresh(self):
        return model_defaults.refresh(self.home, self.hub)

    def test_the_first_run_gives_each_login_its_own_newest_and_keeps_the_rest(self):
        self.assertEqual(len(self.refresh()), 2)

        self.assertEqual((self.model(self.first), self.model(self.second)), ('gpt-9-sol', 'gpt-8-sol'))
        self.assertEqual((self.first / 'config.toml').read_text(), CONFIG.replace('gpt-9-astra', 'gpt-9-sol'))
        backups = sorted(p.read_text() for p in self.hub.glob('backup/*/*-config.toml'))
        self.assertEqual(backups, [CONFIG, CONFIG])
        self.assertEqual(self.refresh(), [])

    def test_later_runs_move_an_older_middle_model_up_and_leave_a_chosen_one(self):
        self.refresh()
        self.offer(self.second, ['gpt-9-sol', 'gpt-8-sol'])
        (self.first / 'config.toml').write_text(CONFIG)  # the user went back to the top family

        self.refresh()

        self.assertEqual((self.model(self.first), self.model(self.second)), ('gpt-9-astra', 'gpt-9-sol'))

    def test_a_catalog_that_cannot_be_read_changes_nothing(self):
        (self.first / 'models_cache.json').write_text('not json')

        self.refresh()

        self.assertEqual((self.first / 'config.toml').read_text(), CONFIG)
        self.assertFalse((self.first / model_defaults.STATE).exists())


if __name__ == '__main__':
    unittest.main()
