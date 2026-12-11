// Shell completion scripts (bash, zsh, fish), generated from a clikit command table: the commands and subcommands,
// each command's flags (a flag's value: a file for `<path>`, else nothing), and each positional argument's values
// (its `choices`, or a kind the app lists at completion time with `<app> __complete <kind>`; the script hides that
// call's errors, so a server that is down or slow only means no values). After `--`, a command with `rest` completes
// files. Old names (`aliasOf`) and internal commands (`__…`) are left out. Node built-ins only.
import type { App, Command } from './clikit.ts'

export const SHELLS = ['bash', 'zsh', 'fish'] as const
export type Shell = (typeof SHELLS)[number]

/** the key of the root node in the generated tables */
const ROOT = '.'

type Word = { word: string; summary: string }
type CmdInfo = { flags: { names: string[]; value: boolean; path: boolean; summary: string }[]; kinds: string[]; rest: boolean }
type Model = { app: string; fn: string; subs: Map<string, Word[]>; cmds: Map<string, CmdInfo> }

/** the commands a completion script offers: not an old name, not internal */
export const completable = (c: Command) => !c.aliasOf && !c.path[0].startsWith('_')

const GLOBALS = [
  { names: ['--json'], value: false, path: false, summary: 'print JSON' },
  { names: ['--no-color'], value: false, path: false, summary: 'no color' },
  { names: ['-h', '--help'], value: false, path: false, summary: 'its help' },
]

function model(app: App): Model {
  const subs = new Map<string, Word[]>()
  const cmds = new Map<string, CmdInfo>()
  const add = (key: string, w: Word) => {
    const l = subs.get(key) ?? []
    if (!l.some((x) => x.word === w.word)) l.push(w)
    subs.set(key, l)
  }
  for (const c of app.commands.filter(completable)) {
    for (let i = 1; i <= c.path.length; i++) {
      const parent = i === 1 ? ROOT : c.path.slice(0, i - 1).join(' ')
      add(parent, { word: c.path[i - 1], summary: i === c.path.length ? c.summary : `${c.path.slice(0, i).join(' ')} commands` })
    }
    const own = (c.flags ?? []).filter((f) => !f.hidden).map((f) => ({ names: [...(f.short ? [`-${f.short}`] : []), `--${f.name}`], value: f.type === 'string', path: f.value === 'path', summary: f.summary }))
    const flags = [...own, ...GLOBALS.filter((g) => !own.some((o) => o.names.includes(g.names[g.names.length - 1])))]
    const kinds = (c.args ?? []).map((a) => (a.choices ? `=${a.choices.join(',')}` : (a.complete ?? '-')))
    cmds.set(c.path.join(' '), { flags, kinds, rest: !!c.rest })
  }
  add(ROOT, { word: 'help', summary: 'the help of a command' })
  return { app: app.name, fn: `_${app.name.replace(/[^A-Za-z0-9]/g, '_')}`, subs, cmds }
}

/** single-quoted for bash, zsh and fish */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
/** fish's single quotes: only \\ and \' are escapes */
const fq = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

function bash(m: Model): string {
  const L: string[] = []
  const table = (name: string, rows: [string, string][]) => {
    L.push(`  local -A ${name}=(`)
    for (const [k, v] of rows) L.push(`    [${sq(k)}]=${sq(v)}`)
    L.push('  )')
  }
  const cmds = [...m.cmds]
  L.push(
    `# ${m.app} completion for bash, made by '${m.app} completion bash' from its command table.`,
    `# Install: ${m.app} completion bash > ~/.local/share/bash-completion/completions/${m.app}`,
    `# (or add 'source <(${m.app} completion bash)' to ~/.bashrc).`,
    `${m.fn}() {`,
    '  local cur=${COMP_WORDS[COMP_CWORD]} prev=${COMP_WORDS[COMP_CWORD-1]}',
    `  local path=${sq(ROOT)} key w i n=0 help=0 skip=0`,
  )
  table('subs', [...m.subs].map(([k, ws]) => [k, ws.map((w) => w.word).join(' ')]))
  table('flags', cmds.map(([k, c]) => [k, c.flags.flatMap((f) => f.names).join(' ')]))
  table('vflags', cmds.map(([k, c]) => [k, ` ${c.flags.filter((f) => f.value).flatMap((f) => f.names).join(' ')} `]))
  table('pflags', cmds.map(([k, c]) => [k, ` ${c.flags.filter((f) => f.path).flatMap((f) => f.names).join(' ')} `]))
  table('kinds', cmds.map(([k, c]) => [k, c.kinds.join(' ')]))
  table('rest', cmds.map(([k, c]) => [k, c.rest ? '1' : '']))
  L.push(
    '  COMPREPLY=()',
    '  for ((i = 1; i < COMP_CWORD; i++)); do',
    '    w=${COMP_WORDS[i]}',
    '    if ((skip)); then skip=0; continue; fi',
    '    if [[ $w == -- ]]; then',
    '      # after --: the command of its own (files)',
    '      [[ -n ${rest[$path]} ]] && { compopt -o default 2>/dev/null; return 0; }',
    '      continue',
    '    fi',
    '    if [[ $w == -* ]]; then [[ ${vflags[$path]} == *" $w "* ]] && skip=1; continue; fi',
    `    if [[ $path == ${sq(ROOT)} && $w == help && $help == 0 ]]; then help=1; continue; fi`,
    `    if [[ $path == ${sq(ROOT)} ]]; then key=$w; else key="$path $w"; fi`,
    '    if ((n == 0)) && [[ -n ${subs[$key]+x} || -n ${flags[$key]+x} ]]; then path=$key; else n=$((n + 1)); fi',
    '  done',
    '  if ((skip)); then',
    '    [[ ${pflags[$path]} == *" $prev "* ]] && compopt -o default 2>/dev/null',
    '    return 0',
    '  fi',
    '  if [[ $cur == -* ]]; then',
    `    if ((help)); then return 0; fi`,
    `    if [[ $path == ${sq(ROOT)} ]]; then COMPREPLY=($(compgen -W '--help --version --json --no-color' -- "$cur")); return 0; fi`,
    '    COMPREPLY=($(compgen -W "${flags[$path]}" -- "$cur"))',
    '    return 0',
    '  fi',
    '  if ((n == 0)) && [[ -n ${subs[$path]+x} ]]; then COMPREPLY=($(compgen -W "${subs[$path]}" -- "$cur")); return 0; fi',
    '  ((help)) && return 0',
    '  local -a ks=(${kinds[$path]})',
    '  local kind=${ks[n]}',
    '  case $kind in',
    "    '' | -) ;;",
    '    =*) kind=${kind#=}; COMPREPLY=($(compgen -W "${kind//,/ }" -- "$cur")) ;;',
    // values from the server or a repo's config: never through compgen -W (it expands $(…) in them); a plain prefix
    // compare, one line a value
    '    *)',
    '      local v',
    '      local -a vals',
    `      mapfile -t vals < <(${m.app} __complete "$kind" 2>/dev/null)`,
    '      for v in "${vals[@]}"; do [[ $v == "$cur"* ]] && COMPREPLY+=("$v"); done',
    '      ;;',
    '  esac',
    '}',
    `complete -F ${m.fn} ${m.app}`,
    '',
  )
  return L.join('\n')
}

function zsh(m: Model): string {
  const L: string[] = []
  const table = (name: string, rows: [string, string][]) => {
    L.push(`  local -A ${name}`, `  ${name}=(`)
    for (const [k, v] of rows) L.push(`    ${sq(k)} ${sq(v)}`)
    L.push('  )')
  }
  const cmds = [...m.cmds]
  const item = (w: string, s: string) => `${w.replace(/:/g, '\\:')}:${oneLine(s)}`
  L.push(
    `#compdef ${m.app}`,
    `# ${m.app} completion for zsh, made by '${m.app} completion zsh' from its command table.`,
    `# Install: ${m.app} completion zsh > "\${fpath[1]}/_${m.app}" (a dir on $fpath), then start a new shell`,
    `# (or add 'source <(${m.app} completion zsh)' to ~/.zshrc, after compinit).`,
    `${m.fn}() {`,
    `  local cur=\${words[CURRENT]} prev=\${words[CURRENT-1]} path_=${sq(ROOT)} key w i n=0 help=0 skip=0`,
  )
  table('subs', [...m.subs].map(([k, ws]) => [k, ws.map((w) => item(w.word, w.summary)).join('\n')]))
  table('flags', cmds.map(([k, c]) => [k, c.flags.flatMap((f) => f.names.map((n) => item(n, f.summary))).join('\n')]))
  table('vflags', cmds.map(([k, c]) => [k, ` ${c.flags.filter((f) => f.value).flatMap((f) => f.names).join(' ')} `]))
  table('pflags', cmds.map(([k, c]) => [k, ` ${c.flags.filter((f) => f.path).flatMap((f) => f.names).join(' ')} `]))
  table('kinds', cmds.map(([k, c]) => [k, c.kinds.join(' ')]))
  table('rest', cmds.map(([k, c]) => [k, c.rest ? '1' : '']))
  L.push(
    '  local -a items',
    '  for ((i = 2; i < CURRENT; i++)); do',
    '    w=${words[i]}',
    '    if ((skip)); then skip=0; continue; fi',
    '    if [[ $w == -- ]]; then',
    '      [[ -n ${rest[$path_]} ]] && { _files; return; }',
    '      continue',
    '    fi',
    '    if [[ $w == -* ]]; then [[ ${vflags[$path_]} == *" $w "* ]] && skip=1; continue; fi',
    `    if [[ $path_ == ${sq(ROOT)} && $w == help && $help == 0 ]]; then help=1; continue; fi`,
    `    if [[ $path_ == ${sq(ROOT)} ]]; then key=$w; else key="$path_ $w"; fi`,
    '    if ((n == 0)) && (( ${+subs[$key]} || ${+flags[$key]} )); then path_=$key; else n=$((n + 1)); fi',
    '  done',
    '  if ((skip)); then',
    '    [[ ${pflags[$path_]} == *" $prev "* ]] && _files',
    '    return',
    '  fi',
    '  if [[ $cur == -* ]]; then',
    '    ((help)) && return',
    `    if [[ $path_ == ${sq(ROOT)} ]]; then items=('--help:this help' '--version:the version' '--json:print JSON' '--no-color:no color'); else items=("\${(@f)flags[$path_]}"); fi`,
    "    _describe -t options 'option' items",
    '    return',
    '  fi',
    "  if ((n == 0)) && (( ${+subs[$path_]} )); then items=(\"${(@f)subs[$path_]}\"); _describe -t commands 'command' items; return; fi",
    '  ((help)) && return',
    '  local -a ks; ks=(${=kinds[$path_]})',
    '  local kind=${ks[n+1]}',
    '  case $kind in',
    "    ''|-) ;;",
    "    =*) items=(${(s:,:)${kind#=}}); compadd -a items ;;",
    `    *) items=(\${(f)"$(${m.app} __complete "$kind" 2>/dev/null)"}); compadd -a items ;;`,
    '  esac',
    '}',
    `if [[ $funcstack[1] == ${m.fn} ]]; then ${m.fn} "$@"; else compdef ${m.fn} ${m.app}; fi`,
    '',
  )
  return L.join('\n')
}

function fish(m: Model): string {
  const cmds = [...m.cmds]
  const P = `__${m.fn.replace(/^_+/, '')}`
  const sw = (fnName: string, what: string, rows: [string, string[]][]) => {
    const L = [`function ${P}_${fnName} --description ${fq(what)}`, '    switch $argv[1]']
    for (const [k, lines] of rows) {
      L.push(`        case ${fq(k)}`)
      for (const l of lines) L.push(`            ${l}`)
    }
    L.push('        case \'*\'', '            return 1', '    end', 'end')
    return L
  }
  const pr = (a: string, b: string) => `printf '%s\\t%s\\n' ${fq(a)} ${fq(oneLine(b))}`
  const L: string[] = [
    `# ${m.app} completion for fish, made by '${m.app} completion fish' from its command table.`,
    `# Install: ${m.app} completion fish > ~/.config/fish/completions/${m.app}.fish`,
    ...sw('subs', 'subcommands of a node', [...m.subs].map(([k, ws]) => [k, ws.map((w) => pr(w.word, w.summary))])),
    ...sw('flags', 'flags of a command', cmds.map(([k, c]) => [k, c.flags.flatMap((f) => f.names.map((n) => pr(n, f.summary)))])),
    ...sw('vflags', 'flags that take a value', cmds.map(([k, c]) => [k, [`echo ${c.flags.filter((f) => f.value).flatMap((f) => f.names).map(fq).join(' ')}`]])),
    ...sw('pflags', 'flags whose value is a path', cmds.map(([k, c]) => [k, [`echo ${c.flags.filter((f) => f.path).flatMap((f) => f.names).map(fq).join(' ')}`]])),
    ...sw('kinds', 'the kinds of the positional arguments', cmds.map(([k, c]) => [k, [`echo ${c.kinds.map(fq).join(' ')}`]])),
    ...sw('rest', 'takes a command after --', cmds.filter(([, c]) => c.rest).map(([k]) => [k, ['return 0']])),
    `function ${P}_state --description 'the command path, positional count, and what to complete'`,
    '    set -l words (commandline -opc)',
    `    set -l path ${fq(ROOT)}`,
    '    set -l n 0',
    '    set -l help 0',
    '    set -l skip 0',
    '    set -e words[1]',
    '    for w in $words',
    '        if test $skip = 1',
    '            set skip 0',
    '            continue',
    '        end',
    '        if test "$w" = --',
    `            if ${P}_rest $path`,
    '                echo files',
    '                return',
    '            end',
    '            continue',
    '        end',
    '        if string match -q -- "-*" $w',
    `            contains -- $w (string split ' ' -- (${P}_vflags $path)); and set skip 1`,
    '            continue',
    '        end',
    `        if test $path = ${fq(ROOT)} -a "$w" = help -a $help = 0`,
    '            set help 1',
    '            continue',
    '        end',
    `        set -l key "$path $w"`,
    `        test $path = ${fq(ROOT)}; and set key $w`,
    `        if test $n = 0; and begin; ${P}_subs $key >/dev/null; or ${P}_flags $key >/dev/null; end`,
    '            set path $key',
    '        else',
    '            set n (math $n + 1)',
    '        end',
    '    end',
    '    if test $skip = 1',
    `        contains -- $words[-1] (string split ' ' -- (${P}_pflags $path)); and echo files; or echo value`,
    '        return',
    '    end',
    '    echo $path',
    '    echo $n',
    '    echo $help',
    'end',
    `function ${P}_complete`,
    `    set -l s (${P}_state)`,
    '    test "$s[1]" = files -o "$s[1]" = value; and return',
    '    set -l path $s[1]',
    '    set -l n $s[2]',
    '    set -l help $s[3]',
    '    set -l cur (commandline -ct)',
    '    if string match -q -- "-*" "$cur"',
    '        test $help = 1; and return',
    `        if test $path = ${fq(ROOT)}`,
    `            ${pr('--help', 'this help')}; ${pr('--version', 'the version')}; ${pr('--json', 'print JSON')}; ${pr('--no-color', 'no color')}`,
    '        else',
    `            ${P}_flags $path`,
    '        end',
    '        return',
    '    end',
    `    if test $n = 0; and ${P}_subs $path`,
    '        return',
    '    end',
    '    test $help = 1; and return',
    `    set -l ks (string split ' ' -- (${P}_kinds $path))`,
    '    set -l kind $ks[(math $n + 1)]',
    '    switch "$kind"',
    "        case '' -",
    "        case '=*'",
    "            string split , -- (string sub -s 2 -- $kind)",
    "        case '*'",
    `            ${m.app} __complete $kind 2>/dev/null`,
    '    end',
    'end',
    `complete -c ${m.app} -f -a '(${P}_complete)'`,
    `complete -c ${m.app} -n 'test (${P}_state)[1] = files' -F`,
    '',
  ]
  return L.join('\n')
}

/** the completion script of `app` for `shell` */
export function completionScript(app: App, shell: Shell): string {
  const m = model(app)
  return shell === 'bash' ? bash(m) : shell === 'zsh' ? zsh(m) : fish(m)
}
