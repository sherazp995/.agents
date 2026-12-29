"""The newest model is picked per login, and a family the policy does not place is named."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parents[2]
sys.path[:0] = [str(SCRIPTS), str(ROOT / 'hub' / 'tests')]
import models  # noqa: E402
from test_model_guard import BIN, CODEX, GuardCase, catalog  # noqa: E402


class CatalogTests(GuardCase):
    def test_the_newest_listed_model_of_a_family_is_picked_per_login(self):
        catalog(self.home / 'old', [('gpt-8-sol', 1)])

        self.assertEqual(models.resolve('codex', 'middle', self.home / 'codex', live=False), 'gpt-9-sol')
        self.assertEqual(models.resolve('codex', 'middle', self.home / 'old', live=False), 'gpt-8-sol')
        self.assertIsNone(models.resolve('codex', 'top', self.home / 'old', live=False))
        self.assertEqual(models.resolve('claude', 'top'), 'opus')

    def test_an_unplaced_family_is_announced(self):
        catalog(self.home / 'codex', CODEX + [('gpt-10-vega', 0)])

        result = subprocess.run([sys.executable, str(BIN / 'model-notice')], input='{}', capture_output=True,
                                text=True, env=self.env)

        self.assertIn('vega (codex)', json.loads(result.stdout)['context'])

    def test_nothing_is_said_when_every_family_is_placed(self):
        result = subprocess.run([sys.executable, str(BIN / 'model-notice')], input='{}', capture_output=True,
                                text=True, env=self.env)

        self.assertEqual(result.stdout, '')


if __name__ == '__main__':
    unittest.main()
