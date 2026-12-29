#!/usr/bin/env python3
"""Which models and efforts are allowed, and today's newest model of a family.

    models.py resolve <claude|codex> <small|middle|top|family>   the name to pass to the CLI
    models.py check <claude|codex> <model> <effort> [codex chat] exit 1 and say why when not allowed;
                                                                  what the user typed in that chat counts
    models.py unplaced                                           families the policy does not place

The policy (../policy.json) names families only. Claude accepts a family name as an alias for its
newest model; Codex has no aliases, so the newest listed model of the family is read from the CLI's
own catalog.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

POLICY_FILE = Path(__file__).resolve().parent.parent / 'policy.json'
RESOLVER = '~/.agents/skills/model-budget/scripts/models.py'
TIERS = ('small', 'middle', 'top')
CODEX_SLUG = re.compile(r'^gpt-\d+(?:\.\d+)*-([a-z]+)$')
CLAUDE_ID = re.compile(r'claude-([a-z]+)-')


def policy():
    return json.loads(POLICY_FILE.read_text())


def placed(client):
    rules = policy()[client]
    return {rules[tier] for tier in TIERS} | set(rules['banned']) | set(rules['unused'])


def codex_home(home=None):
    return Path(home or os.environ.get('CODEX_HOME') or Path.home() / '.codex').expanduser()


def codex_catalog(home=None, live=False):
    """The models this Codex login offers: live from the CLI when asked, else its saved catalog."""
    home = codex_home(home)
    if live:
        try:
            result = subprocess.run(['codex', 'debug', 'models'], capture_output=True, text=True, timeout=30,
                                    stdin=subprocess.DEVNULL, env={**os.environ, 'CODEX_HOME': str(home)})
            models = json.loads(result.stdout).get('models')
            if models:
                return models
        except (OSError, ValueError, subprocess.SubprocessError):
            pass  # the saved catalog below is the fallback
    try:
        return json.loads((home / 'models_cache.json').read_text()).get('models') or []
    except (OSError, ValueError):
        return []


def claude_families(config_dir=None):
    """The model families in Claude Code's saved catalog, the newest fetch."""
    root = Path(config_dir or os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude').expanduser()
    newest, found = -1, set()
    for path in (root / 'cache' / 'model-catalog').glob('*.json'):
        try:
            data = json.loads(path.read_text())
            fetched, catalog = data['fetchedAt'], data['catalog']
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if fetched > newest:
            newest, found = fetched, set(CLAUDE_ID.findall(json.dumps(catalog)))
    return found


def codex_families(home=None, live=False):
    """Families of the listed models; a listed name with no family stands as its own."""
    return {(CODEX_SLUG.match(m['slug']) or [None, m['slug']])[1]
            for m in codex_catalog(home, live) if m.get('visibility') == 'list'}


def family_of(client, name):
    """The family a model name belongs to; a name with no recognisable family is its own."""
    name = re.sub(r'\[\w+\]$', '', str(name).strip().strip('"\''))
    if client == 'claude':
        found = CLAUDE_ID.search(name + '-')
        name = found[1] if found else name
    else:
        found = CODEX_SLUG.match(name)
        name = found[1] if found else name
    return policy()[client]['aliases'].get(name, name)


def newest(family, home=None, live=False):
    """The newest listed Codex model of a family (the catalog's own order), else None."""
    listed = [m for m in codex_catalog(home, live)
              if m.get('visibility') == 'list' and (CODEX_SLUG.match(m['slug']) or [None, None])[1] == family]
    return min(listed, key=lambda m: m.get('priority', 10 ** 6))['slug'] if listed else None


def resolve(client, wanted, home=None, live=True):
    """The model name to pass for a tier or a family, else None when the login offers none."""
    rules = policy()[client]
    family = rules[wanted] if wanted in TIERS else wanted
    return family if client == 'claude' else newest(family, home, live)


def allowed_efforts(granted=()):
    """The policy's efforts, plus any the user permitted: permitting a level permits the lower ones."""
    rules = policy()
    ladder, allowed = rules['effort_ladder'], set(rules['efforts'])
    for level in granted:
        allowed.update(ladder[:ladder.index(level) + 1] if level in ladder else [])
    return allowed


def allowed_families(client, granted=()):
    rules = policy()[client]
    return {rules[tier] for tier in TIERS} | set(granted)


def check(client, model, effort, granted=()):
    """(why it is refused or None, the permissions it needed)."""
    granted = set(granted)
    if not model or str(model) in ('inherit', 'default'):
        return 'no model is named', set()
    if not effort:
        return 'no effort is named', set()
    used, problems = set(), []
    family = family_of(client, model)
    if family not in allowed_families(client):
        rules = policy()[client]
        if family in granted:
            used.add(family)
        elif family in rules['banned']:
            problems.append(f'{family} is the banned most expensive family')
        elif family in rules['unused']:
            problems.append(f'{family} is not used')
        else:
            problems.append(f'"{model}" is a model the policy does not place; ask the user where it goes')
    effort = str(effort).strip().strip('"\'')
    if effort not in allowed_efforts():
        if effort in allowed_efforts(granted) or effort in granted:
            used.add(effort)
        else:
            problems.append(f'{effort} effort is above what is allowed without permission')
    return '; '.join(problems) or None, used


def advice(client, home=None):
    """What to use instead, one line a refusal can carry."""
    names = {tier: resolve(client, tier, home, live=False) or f'the newest {policy()[client][tier]}'
             for tier in TIERS}
    return (f'Search or reading: {names["small"]}, low. Ordinary build or review: {names["middle"]}, medium or low. '
            f'Large or hard work only: {names["top"]}, medium. Anything costlier needs the user to ask for it.')


def unplaced():
    """[(client, family)] the catalogs offer and the policy does not place."""
    return ([('claude', f) for f in sorted(claude_families() - placed('claude'))]
            + [('codex', f) for f in sorted(codex_families() - placed('codex'))])


def main(argv):
    if len(argv) == 3 and argv[0] == 'resolve' and argv[1] in ('claude', 'codex'):
        name = resolve(argv[1], argv[2])
        if not name:
            print(f'models.py: this login lists no {argv[2]} model for {argv[1]}', file=sys.stderr)
            return 1
        print(name)
        return 0
    if len(argv) in (4, 5) and argv[0] == 'check' and argv[1] in ('claude', 'codex'):
        granted = ()
        if len(argv) == 5:
            import grants
            granted = grants.for_chat('codex', argv[4], None)
        problem, _ = check(argv[1], argv[2], argv[3], granted)
        if problem:
            print(f'{problem}. {advice(argv[1])}', file=sys.stderr)
        return 1 if problem else 0
    if argv == ['unplaced']:
        for client, family in unplaced():
            print(f'{client} {family}')
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
