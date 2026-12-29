"""What the user permitted in this chat, read from the chat's own record.

Only messages the CLI recorded as typed by the user count: Claude marks them `origin.kind: human`
(also ones sent while the agent works), Codex tags them `user.text` in a chat that is neither a
headless run nor a helper. Reports from helpers and background tasks, pasted text and quotes never
count. A message permits with a line `allow-model: fable high`, or with a plain sentence such as
"use fable for this"; a later sentence with a "not", "never" or "stop" takes it back.
"""
import json
from pathlib import Path
import re

import models

PASTED = re.compile(r'<([a-z_][\w-]*)\b[^>]*>.*?</\1\b[^>]*>', re.S)
QUOTED = re.compile(r'```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|^[ \t]*>[^\n]*', re.M)
# A code block is pasted text, so no line in it counts. One left open runs to the end.
FENCED = re.compile(r'```[\s\S]*?(?:```|\Z)')
SENTENCE = re.compile(r'(?<=[.!?;])\s+|\n+')
VERB = re.compile(r'\b(use|run|allow|allowed|switch|try|pick|choose|go|spawn|start|launch|set|do|review|build|'
                  r'plan|rethink)\b', re.I)
NEGATION = re.compile(r"\b(no|not|never|without|unless|stop|avoid|ban|banned|block|blocked|refuse|refused|forbid|"
                      r"instead|rather|off|cannot)\b|n['’]t\b|\bdont\b", re.I)
EFFORT_PHRASE = (r'\b{level}[- ](?:effort|reasoning|thinking)\b|\b(?:effort|reasoning|thinking)(?: level)?'
                 r'\s*(?:=|:|to |at |of )?\s*{level}\b|\b(?:at|on) {level}\b(?!\s+(?:\d|level\b))')
LINE = re.compile(r'^\s*allow-model:\s*(.*)$', re.I | re.M)


def terms():
    """{permission name: pattern} for everything that needs one: costly families and efforts. Both
    CLIs' families, since a chat in one can start the other."""
    rules = models.policy()
    families = set()
    for client, known in (('claude', models.claude_families()), ('codex', models.codex_families())):
        families |= (set(rules[client]['banned']) | set(rules[client]['unused']) | known) - models.allowed_families(client)
    patterns = {family: rf'\b{re.escape(family)}\b' for family in families}
    for level in rules['effort_ladder']:
        if level in rules['efforts'] or level == 'minimal':
            continue
        if level in ('high', 'max'):  # everyday words: only next to "effort" or after "at"
            patterns[level] = EFFORT_PHRASE.format(level=level)
        else:
            patterns[level] = rf'\b{level}\b'
    patterns['xhigh'] += r'|\bextra[- ]high\b'
    return patterns


def permitted(messages):
    """{permission name: the sentence that gave it} after reading the messages in order."""
    found, patterns = {}, terms()
    for message in messages:
        text = FENCED.sub(' ', PASTED.sub(' ', message))
        for line in LINE.findall(text):
            for word in re.split(r'[\s,]+', line.strip().lower()):
                if word == 'none':
                    found.clear()
                elif word:
                    found[word] = f'allow-model: {line.strip()}'
        for sentence in SENTENCE.split(QUOTED.sub(' ', LINE.sub(' ', text))):
            named = [name for name, pattern in patterns.items() if re.search(pattern, sentence, re.I)]
            if not named:
                continue
            for name in named:
                if NEGATION.search(sentence):
                    found.pop(name, None)
                elif VERB.search(sentence) and not sentence.rstrip().endswith('?'):
                    found[name] = sentence.strip()
    return found


def records(path):
    try:
        with open(path, errors='ignore') as handle:
            for line in handle:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict):
                    yield record
    except OSError:
        return


def text_of(content):
    if isinstance(content, str):
        return content
    return '\n'.join(block.get('text', '') for block in content or [] if isinstance(block, dict))


def claude_messages(path):
    for record in records(path):
        if record.get('isSidechain') or record.get('isMeta'):
            continue
        if record.get('type') == 'user' and (record.get('origin') or {}).get('kind') == 'human':
            yield text_of((record.get('message') or {}).get('content'))
        queued = record.get('attachment') or {}
        if queued.get('type') == 'queued_command' and (queued.get('origin') or {}).get('kind') == 'human':
            yield text_of(queued.get('prompt'))


def codex_messages(path):
    for record in records(path):
        payload = record.get('payload') or {}
        if record.get('type') == 'session_meta' and (
                payload.get('source') == 'exec' or isinstance(payload.get('source'), dict)):
            return  # a headless run's or a helper's prompt was written by a program, not typed
        if record.get('type') != 'response_item' or payload.get('role') != 'user':
            continue
        kinds = (payload.get('internal_chat_message_metadata_passthrough') or {}).get('content_item_kinds') or []
        typed = [block.get('text', '') for block, kind in zip(payload.get('content') or [], kinds)
                 if kind == 'user.text']
        if typed:
            yield '\n'.join(typed)


def codex_chat_record(session_id, transcript_path):
    """The main chat's record: a helper's event carries its own record, under the parent's session id."""
    if session_id:
        root = models.codex_home() / 'sessions'
        for path in root.resolve().glob(f'*/*/*/rollout-*{session_id}.jsonl'):
            return path
    return transcript_path


def for_chat(client, session_id, transcript_path):
    """{permission name: sentence} for the chat an event came from; nothing when it cannot be read."""
    path = transcript_path if client == 'claude' else codex_chat_record(session_id, transcript_path)
    if not path or not Path(path).is_file():
        return {}
    reader = claude_messages if client == 'claude' else codex_messages
    return permitted(reader(path))
