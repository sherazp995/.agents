#!/usr/bin/env python3
"""Flag signs of AI writing in a draft chat reply or prose doc (not commit messages or PR text).

Patterns come from Wikipedia:Signs of AI writing (see ../references/ai-writing-signs.md)
plus the canned phrases this skill bans. Text inside code fences, inline code and
">" quote lines is skipped, since the rules apply to authored prose only.

Usage: ai_tells.py [FILE]          (reads stdin when FILE is missing or "-")
       ai_tells.py --json [FILE]

Exit status: 0 clean, 1 at least one strong hit or too many weak hits, 2 usage error.
"""
import argparse
import json
import re
import sys

# Weak hits are fine alone; this many per 100 words (or 3 total) fails the text.
WEAK_PER_100_WORDS = 1.5
WEAK_MIN_FAIL = 3

I = re.IGNORECASE
SENTENCE_START = r'(?:^|(?<=[.!?:]\s))'
M = re.MULTILINE


def words(*items):
    return r'(?<!\w)(?:' + '|'.join(items) + r')(?!\w)'


# (category, severity, regex). Severity "strong" fails on one hit.
PATTERNS = [
    # Communication intended for the user / canned chat language
    ('chatbot', 'strong', re.compile(words(
        r'great question', r'excellent (?:point|question)', r"you'?re absolutely right",
        r'certainly!', r'of course!', r"i'?d be (?:happy|glad) to", r"let'?s dive in", r'dive into',
        r'i hope this helps', r'hope (?:this|that) helps', r'feel free to', r'let me know if',
        r'is there anything else', r'would you like me to', r'more detailed breakdown',
        r"i'?ll now", r'i will (?:now )?proceed', r'let me go ahead and', r'i have successfully',
        r'all done!', r'happy (?:coding|editing)!?', r'i hope this (?:message|email) finds you well',
        r'(?:delete|remove) this (?:section|note) before (?:submission|submitting|publishing)'), I)),
    ('filler', 'strong', re.compile(words(
        r"it'?s (?:worth noting|important to (?:note|remember))", r'it is (?:worth noting|important to (?:note|remember))',
        r'at the end of the day', r'to recap'), I)),
    ('recap', 'strong', re.compile(r'^\s*(?:in summary|in conclusion|overall|to sum up)\b[,:]', I | M)),
    ('refusal-or-cutoff', 'strong', re.compile(words(
        r'as an ai(?: language model)?', r'as a large language model',
        r'(?:up to|as of) my last (?:training|knowledge) update', r'my knowledge cutoff'), I)),
    ('hedging-disclaimer', 'strong', re.compile(words(
        r'based on (?:the )?available information', r'does not by itself establish',
        r'while specific details are (?:limited|scarce)',
        r'in the (?:provided|available) (?:sources|search results)', r'maintains a low profile'), I)),
    # Staged emphasis only counts as a standalone move: at a sentence start, or ending the sentence.
    ('staged-emphasis', 'strong', re.compile(
        SENTENCE_START + r"(?:here'?s the thing[:.!]|the thing is,|at its core,|real talk[:.,]|without further ado"
        r"|the real question is (?:whether|how|what|why|not)\b|honestly\?|let'?s break (?:this|it) down[.:!]"
        r"|let that sink in|read that again[.!])"
        r"|\bthat'?s the real (?:win|story|lesson)[.!]", I | M)),
    ('arguing-with-no-one', 'strong', re.compile(words(
        r'a tempting approach would be', r'one might be tempted to', r"don'?t get me wrong[,.]"), I)),
    ('fake-dialogue', 'strong', re.compile(
        r'\bThe (?:problem|issue|solution|fix|catch|result|answer|twist|kicker)\? ', I)),
    # Content: puffery and superficial significance
    ('significance', 'strong', re.compile(words(
        r'(?:stands|serves) as a (?:testament|reminder)', r'is a testament', r'a testament to',
        r'(?:plays?|played) a (?:crucial|pivotal|vital) role',
        r'(?:crucial|pivotal|vital) (?:role|moment)',
        r'underscores? (?:its|the) (?:importance|significance)', r'highlights? (?:its|the) (?:importance|significance)',
        r'reflects broader', r'setting the stage for', r'represents a shift', r'marks a shift',
        r'key turning point', r'evolving landscape', r'indelible mark',
        r'forms part of the wider', r'(?:has|have) shaped (?:the )?(?:conversations?|discussions?|debates?)'), I)),
    ('significance', 'strong', re.compile(words(
        r'enduring legacy', r'reflects? the (?:growing |broader |wider )?(?:influence|importance|significance)',
        r'contribut(?:es|ed) to (?:the )?(?:broader|wider)', r'solidif(?:y|ied|ies) its (?:role|position|status)',
        r'(?:wider|broader) (?:discussions?|debates?|conversations?) (?:about|on|around)',
        r'changing landscape'), I)),
    ('notability', 'strong', re.compile(words(
        r'independent coverage', r'(?:prominent |major |national |regional |local )?media (?:outlets|networks)',
        r'trade publications', r'extensively (?:documented|covered)', r'(?:regional |national )?press coverage'), I)),
    ('source-identification', 'strong', re.compile(words(
        r'(?:website|biography|profile|curriculum vitae) (?:identif(?:y|ies)|lists?|records?|describes?) (?:him|her)\b',
        r'professional profile lists'), I)),
    ('online-presence', 'strong', re.compile(words(
        r'(?:active|strong|growing) (?:digital|online|social media) presence', r'social media presence',
        r'digital presence'), I)),
    ('promotional', 'strong', re.compile(words(
        r'nestled', r'in the heart of', r'groundbreaking', r'renowned', r'diverse array', r'rich tapestry',
        r'natural beauty', r'boasts an?'), I)),
    ('vague-attribution', 'strong', re.compile(words(
        r'experts (?:argue|say|agree)', r'observers have (?:cited|noted)', r'some critics argue',
        r'industry reports', r'widely (?:interpreted|regarded|seen) as', r'(?:described|treated) in (?:the )?scholarship',
        r'(?:modern |some )?(?:researchers|scholars|commentators) (?:treat|view|regard)'), I)),
    ('challenges-outro', 'strong', re.compile(words(
        r'despite these challenges', r'despite (?:its|their) [\w ]{1,40}?, (?:it|they) faces? (?:several|many|numerous) challenges',
        r'future outlook', r'challenges and (?:legacy|opportunities|future directions)', r'future challenges',
        r'faces? (?:several|many|numerous) challenges', r'continues to (?:evolve|thrive)',
        r'the future of [\w ]{1,40}? lies'), I)),
    ('superficial-ing', 'strong', re.compile(
        r',\s+(?:highlighting|underscoring|emphasizing|showcasing|symbolizing|fostering|cultivating)\b', I)),
    ('negative-parallelism', 'strong', re.compile(
        r"\bnot (?:just|only|merely|simply)\b[^.;!?\n]{1,80}?\bbut(?: also)?\b"
        r"|\bno [^,.\n]{1,30}, no [^,.\n]{1,30},? (?:just|only)\b", I)),
    # Placeholders and leaked tokens
    ('placeholder', 'strong', re.compile(
        r'\b(?:INSERT|PASTE)_[A-Z_]+\b|\b\d{4}-XX-XX\b|\bexample\.com/source\d*'
        r"|\[(?:Your|Insert|Describe|Links? to|Exact|Diffs)\b[^\]\n]{0,100}\](?!\()|\[[A-Z][\w' ]{0,30}'s Name\](?!\()"
        r'|\((?:Add|Insert|Paste|Enter) [^)\n]{1,40} here\)|\(If available\)', I)),
    ('leaked-token', 'strong', re.compile(r'contentReference\[oaicite|oai_citation|\[oaicite:\d+\]')),
    ('tracking-param', 'strong', re.compile(
        r'utm_source=(?:chatgpt\.com|openai|copilot\.com)|referrer=grok\.com', I)),
    # Edit summary / commit message boilerplate
    ('procedural', 'strong', re.compile(words(
        r'(?:neutral|encyclopedic) tone', r'for (?:improved |better )?clarity and flow', r'refin(?:ed|ing|e) (?:the )?tone',
        r'(?:with|added) sourced (?:content|information|details)', r'comprehensive (?:formatting )?update',
        r'(?:clarity|neutrality),? and (?:compliance|flow)', r'improv(?:ed|ing|e) (?:the )?(?:sourcing|neutrality|verifiability)'), I)),
    # Style
    ('em-dash', 'strong', re.compile(r'—| – ')),
    ('emoji-bullet', 'strong', re.compile(
        r'^\s*(?:[-*+]\s+|#{1,6}\s+|\d+\.\s+)?[\U0001F300-\U0001FAFF☀-➿⭐✅]', M)),
    ('bold-label-bullet', 'weak', re.compile(r'^\s*(?:[-*+]|\d+\.)\s+\*\*[^*\n]{1,40}[:.]\*\*|^\s*(?:[-*+]|\d+\.)\s+\*\*[^*\n]{1,40}\*\*:', M)),
    ('title-case-heading', 'weak', re.compile(
        r'^#{1,6} +(?:[A-Z][a-z]+(?: (?:and|or|of|the|to|for|in|a|an|on)?)? ?){2,}[A-Z][a-z]+\s*$', M)),
    # Language: AI vocabulary and copula avoidance (weak: fine alone, bad in bulk)
    ('ai-vocabulary', 'weak', re.compile(words(
        r'delve[sd]?', r'delving', r'deep dive', r'tapestry', r'testament', r'pivotal', r'intricate', r'intricacies',
        r'interplay', r'meticulous(?:ly)?', r'vibrant', r'bolster(?:ed|s)?', r'garner(?:ed|s)?', r'crucial',
        r'enduring', r'showcas(?:e|es|ed|ing)', r'underscor(?:e|es|ed|ing)', r'landscape', r'robust',
        r'foster(?:s|ed|ing)?', r'leverag(?:e|es|ed|ing)', r'multifaceted', r'seamless(?:ly)?', r'quietly',
        r'align(?:s)? with', r'resonates? with', r'valuable insights?', r'enhanc(?:e|es|ed|ing)',
        r'highlighting', r'emphasizing', r'universally', r'dependable', r'prioritiz(?:e|es|ed|ing)'), I)),
    ('sentence-additionally', 'weak', re.compile(r'(?:^|[.!?]\s+)(?:Additionally|Moreover|Furthermore|Notably),', M)),
    ('copula-avoidance', 'weak', re.compile(words(r'(?:serves|stands|functions|operates) as(?: an?| the)?'), I)),
    ('stiff-verb', 'weak', re.compile(words(r'utiliz(?:e|es|ed|ing)', r'authored', r'relocated', r'passed away'), I)),
    ('vague-connection', 'weak', re.compile(words(r'in (?:connection|association) with', r'(?:is|was|became) associated with'), I)),
    ('its-not-its', 'weak', re.compile(
        r"(?:^|(?<=[.!?:]\s))(?:it|this|that)(?:'s not| is not| isn't| wasn't| was not)\b[^.;!?\n]{1,60}?[,;—–]\s*(?:it|this|that)(?:'s| is| was)\b", I | M)),
    ('curly-quote', 'weak', re.compile(r'[“”‘’]')),
    ('rather-than', 'weak', re.compile(r'\brather than\b', I)),
]

CODE_FENCE = re.compile(r'^\s*(```|~~~)')
LIST_ITEM = re.compile(r'^\s*(?:[-*+]|\d+\.)\s')
INLINE_CODE = re.compile(r'`[^`\n]*`')


def prose_lines(text):
    """Yield (line_number, line) for authored prose, blanking code and quotes."""
    in_fence, in_indented, previous_blank = False, False, True
    for number, line in enumerate(text.splitlines(), 1):
        if CODE_FENCE.match(line):
            in_fence = not in_fence
            continue
        # An indented code block starts after a blank line and runs while lines stay indented.
        indented = line.startswith(('    ', '\t')) and not LIST_ITEM.match(line)
        in_indented = indented and (previous_blank or in_indented)
        previous_blank = not line.strip()
        if in_fence or in_indented or line.lstrip().startswith('>'):
            continue
        yield number, INLINE_CODE.sub(lambda m: ' ' * len(m.group()), line)


def scan(text):
    """Return {'hits': [...], 'words': n, 'strong': n, 'weak': n, 'failed': bool}."""
    lines = list(prose_lines(text))
    prose = '\n'.join(line for _, line in lines)
    starts, offset = [], 0
    for number, line in lines:
        starts.append((offset, number))
        offset += len(line) + 1
    hits = []
    for category, severity, pattern in PATTERNS:
        for match in pattern.finditer(prose):
            line_number = next(n for start, n in reversed(starts) if start <= match.start())
            hits.append({'line': line_number, 'category': category, 'severity': severity,
                         'match': match.group().strip()})
    hits.sort(key=lambda h: (h['line'], h['category']))
    word_count = len(re.findall(r"[A-Za-z']+", prose))
    strong = sum(h['severity'] == 'strong' for h in hits)
    weak = len(hits) - strong
    weak_limit = max(WEAK_MIN_FAIL, WEAK_PER_100_WORDS * word_count / 100)
    return {'hits': hits, 'words': word_count, 'strong': strong, 'weak': weak,
            'failed': strong > 0 or weak >= weak_limit}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('file', nargs='?', default='-')
    parser.add_argument('--json', action='store_true', help='print the full result as JSON')
    args = parser.parse_args(argv)
    try:
        if args.file == '-':
            text = sys.stdin.read()
        else:
            with open(args.file, encoding='utf-8') as handle:
                text = handle.read()
    except OSError as error:
        print(f'ai_tells: {error}', file=sys.stderr)
        return 2
    result = scan(text)
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        for hit in result['hits']:
            print(f"{hit['line']}: {hit['severity']} {hit['category']}: {hit['match']}")
        verdict = 'FAIL' if result['failed'] else 'PASS'
        print(f"{verdict}: {result['strong']} strong, {result['weak']} weak in {result['words']} words")
    return 1 if result['failed'] else 0


if __name__ == '__main__':
    sys.exit(main())
