# Kerstel Terminal shell integration for bash (bash 3.2 on macOS and newer).
# Started as `bash --rcfile <this> -i`, so load the user's files like a login shell.
# Debian and Ubuntu bash already read /etc/bash.bashrc for this shell, and their
# /etc/profile reads it again when PS1 is set: hide PS1 so it runs once.
if [ -r /etc/profile ]; then
  _ks_ps1=$PS1; unset PS1
  . /etc/profile
  PS1=$_ks_ps1; unset _ks_ps1
fi
if [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"
fi

_ks_ran=0
_ks_at_prompt=0
_ks_hist_before=
_ks_precmd() {
  local code=$?
  [ "$_ks_ran" = 1 ] && printf '\e]133;D;%s\a' "$code"
  _ks_ran=0
  printf '\e]7;file://%s%s\a' "${HOSTNAME:-localhost}" "${PWD//\%/%25}"
  printf '\e]133;A\a'
}
# Runs after every PROMPT_COMMAND part: notes the newest history entry, so the
# next command can tell whether history recorded it, then arms the preexec hook.
_ks_arm() {
  _ks_hist_before=$(HISTTIMEFORMAT= builtin history 1)
  _ks_at_prompt=1
}
# Called from the DEBUG trap with the status to hand back: 0, or the status of a
# user trap that runs first, since under `shopt -s extdebug` it decides whether the command runs.
_ks_preexec() {
  [ "$_ks_at_prompt" = 1 ] || return "$1"
  [ "$BASH_COMMAND" = "_ks_precmd" ] && return "$1"
  _ks_at_prompt=0
  _ks_ran=1
  local raw line
  raw=$(HISTTIMEFORMAT= builtin history 1)
  line=$(printf '%s' "$raw" | sed 's/^ *[0-9]* *//')
  # History skipped this command (HISTCONTROL=ignorespace, ignoredups, HISTIGNORE),
  # so the newest entry is the one before. Keep it only when this command repeats
  # it: bash is running all of it, or its first part before `|`, `;` or `&`.
  # Otherwise label it with the command bash is running.
  if [ "$raw" = "$_ks_hist_before" ]; then
    local rest=${line#"$BASH_COMMAND"}
    rest=${rest#"${rest%%[![:space:]]*}"}
    if [ "${line#"$BASH_COMMAND"}" = "$line" ]; then
      line=$BASH_COMMAND
    else
      case "$rest" in
        "" | "|"* | ";"* | "&"*) ;;
        *) line=$BASH_COMMAND ;;
      esac
    fi
  fi
  printf '\e]6973;cmd;%s\a' "$(printf '%s' "$line" | base64 | tr -d '\n')"
  printf '\e]133;C\a'
  return "$1"
}
# Ours runs first and _ks_arm last. Since bash 5.1 PROMPT_COMMAND can be an array
# (systemd's /etc/profile.d hook makes it one), and every element must run before
# _ks_arm, or the next one would be taken for the user's command.
case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in
  "declare -a"*) PROMPT_COMMAND=(_ks_precmd "${PROMPT_COMMAND[@]}" _ks_arm) ;;
  *) PROMPT_COMMAND="_ks_precmd${PROMPT_COMMAND:+;$PROMPT_COMMAND};_ks_arm" ;;
esac
# Keep a DEBUG trap the user's own files set (bash-preexec, which prompts such as
# starship use for timing) and run ours after it, so it still sees its own `$_`.
_ks_user_debug=$(trap -p DEBUG)
if [ -n "$_ks_user_debug" ]; then
  _ks_user_debug=${_ks_user_debug#trap -- }
  eval "_ks_user_debug=${_ks_user_debug% DEBUG}"
  trap -- "$_ks_user_debug"'
_ks_preexec "$?"' DEBUG
else
  trap '_ks_preexec 0' DEBUG
fi
unset _ks_user_debug
