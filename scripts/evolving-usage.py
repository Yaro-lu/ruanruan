#!/usr/bin/env python3
"""Compatibility entry for the original Ark report."""
import runpy
import sys
from pathlib import Path

if __name__ == "__main__":
    sys.argv.extend(["--provider", "ark"])
    runpy.run_path(str(Path(__file__).resolve().with_name("dialogue-usage.py")), run_name="__main__")
