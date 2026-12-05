"""Refresh the search index by hand. The agent API also does this at start-up.

    uv sync --extra embed      # optional: without it documents are stored without vectors
    uv run python scripts/build_kb_docs.py [--dry-run]
"""
import sys

from autobroker.kb.index import refresh

print(refresh(dry_run="--dry-run" in sys.argv))
