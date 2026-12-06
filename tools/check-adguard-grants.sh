#!/bin/sh
# Fails if any given userscript uses a GM_ function AdGuard doesn't support.
# Allowlist from https://adguard.com/kb/general/extensions/

allowed='GM_info|GM_getValue|GM_setValue|GM_listValues|GM_deleteValue|GM_getResourceURL|GM_getResourceText|GM_setClipboard|GM_xmlhttpRequest|GM_openInTab|GM_addStyle|GM_log|GM_addElement'

[ $# -gt 0 ] || { echo "usage: $0 file.user.js..." >&2; exit 2; }

bad=$(grep -ohE '\bGM_[A-Za-z]+' "$@" | sort -u | grep -vxE "$allowed")
if [ -n "$bad" ]; then
    echo "Not supported by AdGuard:" >&2
    echo "$bad" >&2
    exit 1
fi
