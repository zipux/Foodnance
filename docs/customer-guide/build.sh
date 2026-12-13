#!/bin/sh
# Rebuild the customer guide: edit guide.html, then run this.
cd "$(dirname "$0")" && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --user-data-dir="$(mktemp -d)" --no-pdf-header-footer --virtual-time-budget=15000 --print-to-pdf="foodnance-getting-started.pdf" "file://$PWD/guide.html"
