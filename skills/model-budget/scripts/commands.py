"""`claude -p` and `codex exec` in a shell command: do they name an allowed model and effort?

The command is parsed, never run. A name the parser cannot read (a variable) is refused, except the
resolver call written in place of the name. Commands a script file or another program builds are
out of sight.
"""
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import re

import models

BIN = Path(__file__).resolve().parents[3] / 'hooks' / 'bin'
guard = SourceFileLoader('git_guard', str(BIN / 'git-guard')).load_module()
remote = SourceFileLoader('no_remote_writes', str(BIN / 'no-remote-writes')).load_module()

RESOLVED = re.compile(r'models\.py["\']?\s+resolve\s+(?:claude|codex)\s+([a-z]+)')
HELP = {'-h', '--help', '-v', '--version', '-V'}
CODEX_WITH_VALUE = {'-c', '--config', '-m', '--model', '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval',
                    '-p', '--profile', '-i', '--image', '--enable', '--disable', '--color', '-o',
                    '--output-last-message', '--output-schema', '--add-dir', '--web-search', '--service-tier'}
# This machine's standing exceptions (git-ignored), for work whose own rules require a costly effort.
EXCEPTIONS = Path(__file__).resolve().parents[3] / 'local' / 'model-budget.json'
UNSANDBOXED = {'--dangerously-bypass-approvals-and-sandbox', '--yolo', '--full-auto'}
EXAMPLE = {'claude': '--model <name> --effort <level>', 'codex': '-m <name> -c model_reasoning_effort=<level>'}


def simple_commands(parsed, depth=0):
    """(words from the program on, the assignments before it) for every command that would run."""
    _, masked, substitutions = parsed
    for words in guard.segments(masked):
        for marker, (body, original) in substitutions.items():
            if any(marker in word for word in words):
                yield from simple_commands(body, depth)
                words = [word.replace(marker, original) for word in words]
        program = remote.command_words(words)
        if not program:
            continue
        name = os.path.basename(program[0])
        if name in remote.SHELLS or name == 'eval':
            inner = ' '.join(program[1:]) if name == 'eval' else remote.shell_string(name, program[1:])
            if inner and depth < 5:
                yield from simple_commands(guard.parse_shell(inner), depth + 1)
            continue
        yield program, [word for word in words[:len(words) - len(program)] if '=' in word]


def named(program, assignments):
    """(client, models, efforts) when the command starts a model without a chat, else None."""
    client, args = os.path.basename(program[0]), program[1:]
    args = args[:args.index('--')] if '--' in args else args
    if client == 'claude':
        if not any(a == '--print' or re.fullmatch(r'-[A-Za-z]*p[A-Za-z]*', a) for a in args) or HELP & set(args):
            return None
        chosen = remote.option_values(args, ['--model'])
        for fallback in remote.option_values(args, ['--fallback-model']):
            chosen += fallback.split(',') if chosen else []
        efforts = remote.option_values(args, ['--effort'])
        efforts += [a.split('=', 1)[1] for a in assignments if a.startswith('CLAUDE_CODE_EFFORT_LEVEL=')]
        return client, chosen, efforts
    if client == 'codex':
        subcommand = remote.positionals(args, CODEX_WITH_VALUE)[:1]
        if subcommand not in (['exec'], ['e'], ['review']) or HELP & set(args):
            return None
        config = [v.split('=', 1) for v in remote.option_values(args, ['-c', '--config']) if '=' in v]
        chosen = remote.option_values(args, ['-m', '--model']) + [v for k, v in config if k.strip() == 'model']
        return client, chosen, [v for k, v in config if k.strip() == 'model_reasoning_effort']
    return None


def readable(client, value):
    """The value as written, the family a resolver call stands for, or None when it cannot be read."""
    resolved = RESOLVED.search(value)
    if resolved:
        wanted = resolved[1]
        return models.policy()[client][wanted] if wanted in models.TIERS else wanted
    if guard.EXPANSION in value or '$(' in value or '`' in value:
        return None
    return value.strip().strip('"\'')


def read_only(args):
    """True when a `codex` command says it runs in the read-only sandbox and nothing widens that."""
    args = args[:args.index('--')] if '--' in args else args  # what follows is prompt text
    config = [v.split('=', 1) for v in remote.option_values(args, ['-c', '--config']) if '=' in v]
    modes = remote.option_values(args, ['-s', '--sandbox']) + [v for k, v in config if k.strip() == 'sandbox_mode']
    widened = UNSANDBOXED & set(args) or remote.option_values(args, ['--add-dir'])
    return bool(modes) and not widened and all(mode.strip().strip('"\'') == 'read-only' for mode in modes)


def excepted(program, model, effort, cwd):
    """True when a standing exception covers this start: a read-only `codex` run, from a chat working
    inside the exception's folder, of its family at its effort."""
    if os.path.basename(program[0]) != 'codex' or not cwd or not read_only(program[1:]):
        return False
    try:
        path = Path(os.environ.get('MODEL_BUDGET_EXCEPTIONS') or EXCEPTIONS)
        rules = json.loads(path.read_text())['codex_readonly_exceptions']
        here = Path(cwd).expanduser().resolve()
        return any(here.is_relative_to(Path(rule['folder']).expanduser().resolve())
                   and models.family_of('codex', model) == rule['family'] and effort == rule['effort']
                   for rule in rules)
    except (OSError, ValueError, KeyError, TypeError):  # no file, or one that cannot be read: no exception
        return False


def problems(command, grants, cwd=None):
    """([refusals], {permission: sentence} used). `grants()` is read only when something needs it."""
    found, used = [], {}
    if not re.search(r'\b(claude|codex)\b', command):
        return found, used
    for program, assignments in simple_commands(guard.parse_shell(command)):
        start = named(program, assignments)
        if not start:
            continue
        client, chosen, efforts = start
        chosen = [readable(client, value) for value in chosen]
        efforts = [value.strip().strip('"\'') for value in efforts]
        if None in chosen or any(guard.EXPANSION in e or '$' in e for e in efforts):
            found.append(f'`{client}`: the model or effort is a variable the check cannot read; write the value, '
                         f'or for the model "$(python3 {models.RESOLVER} resolve {client} middle)"')
            continue
        for model in chosen or [None]:
            for effort in efforts or [None]:
                problem, needed = models.check(client, model, effort)
                if problem and model and effort and excepted(program, model, effort, cwd):
                    problem, _ = models.check(client, model, effort, {effort})
                if problem and model and effort:
                    permitted = grants()
                    problem, needed = models.check(client, model, effort, permitted)
                    used.update({name: permitted[name] for name in needed})
                if problem:
                    found.append(f'`{client}`: {problem}. Pass {EXAMPLE[client]}. {models.advice(client)}')
    return list(dict.fromkeys(found)), used
