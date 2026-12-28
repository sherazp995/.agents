import { existsSync } from 'node:fs'

/** The login shell the shell tests run: zsh as on a Mac, bash where zsh is not installed (GitHub's Linux runner). */
export const LOGIN_SHELL = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash'

/** What that shell exits with when the line does not parse. */
export const SYNTAX_ERROR_CODE = LOGIN_SHELL.endsWith('zsh') ? 1 : 2
