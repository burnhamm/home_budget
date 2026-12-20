"""Write a timestamped backup of the budget database.

Usage:  python -m scripts.backup [DEST_DIR] [--keep N]

Uses SQLite's online backup API, so it is safe to run while the app is running
(for example from a daily cron job or systemd timer). Keeps the newest N backups
(default 30) in DEST_DIR (default ./backups).
"""

from __future__ import annotations

import argparse
import datetime as dt
from pathlib import Path

from app.config import PROJECT_ROOT, load_config
from app.db import backup_to


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("dest", nargs="?", default=str(PROJECT_ROOT / "backups"))
    parser.add_argument("--keep", type=int, default=30, help="number of backups to keep (0 = all)")
    args = parser.parse_args()

    config = load_config()
    if not config.db_path.exists():
        raise SystemExit(f"database not found: {config.db_path}")
    dest_dir = Path(args.dest)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"budget-backup-{dt.datetime.now():%Y%m%d-%H%M%S}.sqlite"
    backup_to(config.db_path, dest)
    print(f"backup written: {dest}")

    if args.keep > 0:
        old = sorted(dest_dir.glob("budget-backup-*.sqlite"))[: -args.keep]
        for path in old:
            path.unlink()
            print(f"removed old backup: {path}")


if __name__ == "__main__":
    main()
