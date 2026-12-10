"""Tests for ai_tells.py. Run: python3 -m unittest discover -s ~/.agents/skills/human-conversation/scripts"""
import io
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ai_tells  # noqa: E402

SKILL_DIR = Path(__file__).resolve().parent.parent


def categories(text):
    return {hit['category'] for hit in ai_tells.scan(text)['hits']}


class StrongPatterns(unittest.TestCase):
    """One example per strong category, taken from the Wikipedia page or this skill's ban list."""
    CASES = {
        'chatbot': ['Great question! The cache is cold.', 'Hope this helps.', "I'll now check the logs.",
                    'Let me know if you need anything else.', 'Certainly! Here it is.'],
        'filler': ["It's worth noting that the job retries.", 'It is important to note the limit.'],
        'recap': ['In summary, the fix works.', 'Overall, things look fine.'],
        'refusal-or-cutoff': ['As an AI language model, I cannot.', 'As of my last knowledge update, it was 3.'],
        'hedging-disclaimer': ['Based on available information, it ships Friday.',
                               'While specific details are limited, it seems fine.'],
        'fake-dialogue': ['The problem? The cache. The fix? A TTL.'],
        'significance': ['The cache plays a pivotal role in startup.', 'It stands as a testament to good design.',
                         'This change marks a shift in how we deploy.'],
        'promotional': ['The office is nestled in the heart of town.', 'A groundbreaking, renowned library.'],
        'vague-attribution': ['Experts argue that Postgres is better.', 'Some critics argue otherwise.'],
        'challenges-outro': ['Despite these challenges, the project continues.'],
        'superficial-ing': ['The test passes, highlighting the fix.', 'We renamed it, underscoring the intent.'],
        'negative-parallelism': ['This is not just slow but also wrong.',
                                 'No tests, no docs, just vibes.'],
        'placeholder': ['See INSERT_SOURCE_URL_HERE.', 'accessed 2025-XX-XX', 'Signed, [Your Name]'],
        'leaked-token': ['Paris is in France. contentReference[oaicite:1]{index=1}'],
        'tracking-param': ['https://docs.example.org/x?utm_source=chatgpt.com'],
        'procedural': ['Comprehensive formatting update: fixed tables.', 'Edited for a neutral tone.'],
        'em-dash': ['The fix works — mostly.', 'The fix works – mostly.'],
        'staged-emphasis': ["Caching cuts repeat work. That's the real win.", "Here's the thing: it never retried.",
                            'At its core, this is a cache problem.', 'Is it worth it? Honestly? It depends.',
                            "Let's break it down.", 'Read that again.', 'The real question is whether it scales.'],
        'arguing-with-no-one': ['A tempting approach would be to restart the service nightly.'],
        'emoji-bullet': ['- ✅ Tests pass', '## 🚀 Launch'],
        'notability': ['Her work has been featured by major media outlets.', 'It received independent coverage.'],
        'source-identification': ['His personal website identifies him as a retired officer.'],
        'online-presence': ['The mall maintains a strong digital presence on Instagram.'],
    }
    MORE = {
        'placeholder': ['[Describe the section that needs editing]', 'Website: (Add your channel URL here)'],
        'chatbot': ['I hope this message finds you well.'],
        'procedural': ['Improved clarity and flow; refined tone.', 'Added sourced content to the history section.'],
        'challenges-outro': ['The town faces several challenges, including traffic.'],
        'significance': ["This etymology highlights the community's enduring legacy."],
    }

    def test_each_strong_example_is_caught_and_fails(self):
        for category, examples in self.CASES.items():
            for text in examples:
                with self.subTest(category=category, text=text):
                    self.assertIn(category, categories(text))
                    self.assertTrue(ai_tells.scan(text)['failed'])

    def test_more_examples_from_the_page(self):
        for category, examples in self.MORE.items():
            for text in examples:
                with self.subTest(category=category, text=text):
                    self.assertIn(category, categories(text))

    def test_every_strong_category_has_an_example(self):
        strong = {c for c, severity, _ in ai_tells.PATTERNS if severity == 'strong'}
        self.assertEqual(strong, set(self.CASES))


class WeakPatterns(unittest.TestCase):
    def test_one_weak_word_in_a_long_reply_passes(self):
        text = ('The retry loop ran twice because both listeners handled the click. '
                'I removed the second listener and the login spec passes now. ') * 3 + 'It is a crucial fix.'
        result = ai_tells.scan(text)
        self.assertEqual(result['strong'], 0)
        self.assertEqual(result['weak'], 1)
        self.assertFalse(result['failed'])

    def test_dense_ai_vocabulary_fails(self):
        text = ('Somali cuisine is an intricate and vibrant tapestry. Additionally, merchants played '
                'a crucial part, showcasing robust trade.')
        result = ai_tells.scan(text)
        self.assertGreaterEqual(result['weak'], 3)
        self.assertTrue(result['failed'])

    def test_weak_categories(self):
        cases = {
            'copula-avoidance': 'The script serves as the entry point.',
            'stiff-verb': 'We utilized a queue.',
            'vague-connection': 'He was arrested in connection with the case.',
            'rather-than': 'Use a set rather than a list.',
            'curly-quote': 'It’s fixed.',
            'its-not-its': "It's not a bug, it's a feature.",
            'sentence-additionally': 'It works. Additionally, it is fast.',
            'bold-label-bullet': '- **Speed:** it is fast',
            'title-case-heading': '## Next Steps For The Release',
        }
        for category, text in cases.items():
            with self.subTest(category=category):
                self.assertIn(category, categories(text))
                self.assertEqual(ai_tells.scan(text)['strong'], 0, text)


class CleanText(unittest.TestCase):
    """The skill's own 'After' examples and plain replies must pass."""
    GOOD = [
        'The callback runs twice because both listeners handle the click.',
        "I'm checking where the session cookie gets dropped.",
        'Fixed the redirect loop. The three login specs pass.',
        "I couldn't run the tests because the database connection was refused. "
        "The database may be stopped, but I haven't checked that yet.",
        "I'd keep the validation. Removing it would let duplicate emails through. "
        'We can fix the import to skip existing accounts.',
        "How stale can the results be? I'd use five minutes if they don't need to update immediately.",
        "Nothing from the plan. It's all built and committed. The one thing I'd still do is a real review "
        "run to see it finish on its own, and the commit isn't pushed yet. Want me to start that run?",
        'Use a hyphen-separated slug, e.g. ai-tells, and keep the 8-20 range.',
        'The gem is listed in the Gemfile, so bundle install picks it up.',
        'An empty string should be treated as nil here.',
        'The records table lists the user ID and the visit date.',
    ]

    def test_good_replies_have_no_hits(self):
        for text in self.GOOD:
            with self.subTest(text=text):
                self.assertEqual(ai_tells.scan(text)['hits'], [])

    def test_commit_and_pr_prose_has_no_hits(self):
        # Ordinary commit, PR and dev sentences that once tripped the checker.
        clean = [
            'If it is not set, it is nil.',
            'Refactored the parser while preserving behaviour.',
            'Move the hook, preserving existing callbacks.',
            'Addressed reviewer feedback on the query.',
            'Improve readability of the importer.',
            'Store PHI in compliance with HIPAA.',
            'See [Add a migration](docs/migrate.md) for the steps.',
            'Run git diff -- app/models to see it.',
            'This API is not widely available in Safari.',
            'The records list them by visit date.',
            'The user is identified by email as the owner.',
            'Updated the totals, reflecting the new rows.',
            'The index plays a key role in lookup speed.',
            'Ensure the job adheres to the retry policy.',
            'The importer faces new challenges once payers send XML.',
            'The future of the v1 API depends on the mobile release.',
            'The bug is deeply rooted in the session store.',
            'Make the modal the focal point of the page.',
            'Keep the commitment to backward compatibility for v1 clients.',
            'The form shows [Enter a date] as the placeholder text.',
            "Here's the fix: retry once, then give up.",
            'The thing is broken on staging.',
            'Honestly, the old version was fine.',
            "Let's break it down into two PRs.",
            'Please read that again after deploy.',
            'At its core the parser is a state machine.',
            "Here's the thing I found in the logs.",
            'The real question is answered in PR 12.',
            "Don't get me wrong flags on the CLI cause this.",
        ]
        for text in clean:
            with self.subTest(text=text):
                self.assertEqual(ai_tells.scan(text)['hits'], [])

    def test_dev_corrections_pass_as_one_weak_hit(self):
        for text in ["Rename the class. It isn't used elsewhere, it's safe to delete.",
                     "It's not cached; it's computed on each call.", "This isn't flaky, it's a race."]:
            with self.subTest(text=text):
                result = ai_tells.scan(text)
                self.assertEqual(result['strong'], 0)
                self.assertFalse(result['failed'])
        clean = []
        for text in clean:
            with self.subTest(text=text):
                self.assertEqual(ai_tells.scan(text)['hits'], [])

    def test_indented_code_block_is_skipped(self):
        text = 'Run this:\n\n    echo "It’s a testament — truly"\n    git diff -- app\n\nThen check the output.'
        self.assertEqual(ai_tells.scan(text)['hits'], [])

    def test_indented_list_continuation_is_still_checked(self):
        text = '- First item\n    continues here — with a dash.'
        self.assertIn('em-dash', categories(text))

    def test_code_inline_code_and_quotes_are_skipped(self):
        text = ('Run `grep "delve — tapestry"` to see it.\n'
                '```\nprint("Great question! It’s a testament — truly")\n```\n'
                '> Experts argue this plays a pivotal role.\n'
                'That quote is from the old README.')
        self.assertEqual(ai_tells.scan(text)['hits'], [])

    def test_line_numbers_point_at_the_hit(self):
        text = 'First line is fine.\n```\ncode\n```\nThird prose line — oops.'
        hits = ai_tells.scan(text)['hits']
        self.assertEqual([(h['line'], h['category']) for h in hits], [(5, 'em-dash')])


class Cli(unittest.TestCase):
    def run_cli(self, path):
        out = io.StringIO()
        with redirect_stdout(out):
            code = ai_tells.main([str(path)])
        return code, out.getvalue()

    def test_exit_codes(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder) / 'draft.md'
            tmp.write_text('Fixed it. The spec passes.')
            self.assertEqual(self.run_cli(tmp)[0], 0)
            tmp.write_text('Great question! Hope this helps.')
            code, out = self.run_cli(tmp)
            self.assertEqual(code, 1)
            self.assertIn('FAIL', out)
        self.assertEqual(ai_tells.main(['/nonexistent/file.txt']), 2)


class SkillDocs(unittest.TestCase):
    def test_reference_covers_every_wikipedia_section(self):
        text = (SKILL_DIR / 'references' / 'ai-writing-signs.md').read_text()
        for heading in ['Caveats', 'Content', 'Language and grammar', 'Style', 'Communication intended for the user',
                        'Markup irregularities', 'Citations', 'Comment-specific indicators', 'Edit summaries',
                        'Miscellaneous', 'Signs of human writing', 'Ineffective indicators', 'Historical indicators']:
            with self.subTest(heading=heading):
                self.assertRegex(text, rf'(?m)^## \d+\. {heading}')

    def test_skill_links_reference_and_script(self):
        text = (SKILL_DIR / 'SKILL.md').read_text()
        self.assertIn('references/ai-writing-signs.md', text)
        self.assertIn('scripts/ai_tells.py', text)


if __name__ == '__main__':
    unittest.main()
