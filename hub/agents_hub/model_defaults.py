"""Keep each Codex login's default model on the newest middle-family model (skill: model-budget).

The first run for a login sets it. Later runs only move an older middle model up, so a model the
user chose stays. Nothing changes when the login's saved catalog cannot be read. Names come from
that catalog, never from here.
"""

from importlib.machinery import SourceFileLoader
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import time
import tomllib

from . import registry, tomledit

HUB = Path(__file__).resolve().parents[2]
STATE = 'agents-hub-model.json'
MODELS = Path('skills') / 'model-budget' / 'scripts' / 'models.py'


def resolver(hub):
    loader = SourceFileLoader('model_budget_models', str(hub / MODELS))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


def version(slug, family):
    """(6, 2) for gpt-6.2-<family>; None for any other name."""
    found = re.fullmatch(rf'gpt-(\d+(?:\.\d+)*)-{re.escape(family)}', str(slug))
    return tuple(map(int, found[1].split('.'))) if found else None


def logins(home, hub=HUB):
    """Every Codex login folder on this machine, once each."""
    client = next((c for c in registry.load(hub)['clients'] if c['name'] == 'codex'), None)
    if client is None or not (hub / MODELS).exists() or not registry.installed(home, client):
        return []
    primary, extras = registry.profiles(home, client)
    found, seen = [], set()
    for login in [primary, *extras]:
        if login.is_dir() and (login / 'config.toml').resolve() not in seen:
            seen.add((login / 'config.toml').resolve())
            found.append(login)
    return found


def plan(login, hub=HUB):
    """(what would change, or None; the new config.toml text, or None; the model) for one login.
    None when its catalog offers no middle model."""
    models = resolver(hub)
    family = models.policy()['codex']['middle']
    wanted = models.newest(family, login)
    if wanted is None:
        return None
    config = login / 'config.toml'
    text = config.read_text() if config.exists() else ''
    current = tomllib.loads(text).get('model')
    first = not (login / STATE).exists()
    older = version(current, family)
    if current == wanted or not (first or (older and older < version(wanted, family))):
        return None, None, wanted
    edited = tomledit.edit(text, {('model',): wanted}, [])
    if edited is None:
        raise ValueError(f'cannot set model in {config} without changing other settings; set it by hand')
    return f'set model = "{wanted}" (was {json.dumps(current)})', edited, wanted


def write(login, edited, model, backup_dir):
    """Back up config.toml, write the new text, and record that the first run is done."""
    if edited is not None:
        config = (login / 'config.toml').resolve()  # keep a linked config.toml a link
        if config.exists():
            backup_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(config, backup_dir / f'{login.name}-config.toml')
        temporary = config.with_name(config.name + '.tmp')
        temporary.write_text(edited)
        if config.exists():
            shutil.copymode(config, temporary)
        os.replace(temporary, config)
    (login / STATE).write_text(json.dumps({'set': model}) + '\n')


def refresh(home, hub=HUB):
    """The scheduled job: apply every login's change. Returns one line per change or problem."""
    lines = []
    backup_dir = hub / 'backup' / f"model-defaults-{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}"
    for login in logins(home, hub):
        try:
            planned = plan(login, hub)
            if planned is None:
                continue
            change, edited, model = planned
            if change or not (login / STATE).exists():
                write(login, edited, model, backup_dir)
            if change:
                lines.append(f'{login.name}: {change}')
        except (OSError, ValueError) as error:
            lines.append(f'{login.name}: default model not checked ({error})')
    return lines
