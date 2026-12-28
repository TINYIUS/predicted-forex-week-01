"""Sandbox entrypoint for predicted-forex-week-01.

The sandbox runs offline with no secrets; all it does is copy the signed
bind receipt PREDICTED.json from the repository root to /output so make.fun
can read the predicted.gg performance window. The live forex bot itself is
node/bot.mjs and runs on the entrant's own machine.
"""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path


def main() -> int:
    bot_dir = Path(os.environ.get("MAKEFUN_BOT_DIR", "/bot"))
    output_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", "/output"))
    output_dir.mkdir(parents=True, exist_ok=True)
    source = bot_dir / "PREDICTED.json"
    target = output_dir / "PREDICTED.json"
    try:
        shutil.copyfile(source, target)
    except OSError as exc:
        print(f"could not copy PREDICTED.json from {bot_dir}: {exc}", file=sys.stderr)
        return 1
    print(f"copied {source} -> {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
