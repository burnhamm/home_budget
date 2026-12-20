"""Settings loaded from an optional TOML file, overridden by environment variables.

Lookup order (later wins):
  1. built-in defaults
  2. config file: $BUDGET_CONFIG, or ./config.toml next to the project root
  3. environment variables BUDGET_DB_PATH, BUDGET_HOST, BUDGET_PORT
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent


@dataclass(frozen=True)
class Config:
    db_path: Path
    host: str
    port: int


def load_config() -> Config:
    values: dict = {"db_path": "data/budget.db", "host": "127.0.0.1", "port": 8000}

    config_file = Path(os.environ.get("BUDGET_CONFIG", PROJECT_ROOT / "config.toml"))
    if config_file.is_file():
        with config_file.open("rb") as fh:
            values.update(tomllib.load(fh))

    env_map = {"BUDGET_DB_PATH": "db_path", "BUDGET_HOST": "host", "BUDGET_PORT": "port"}
    for env_name, key in env_map.items():
        if os.environ.get(env_name):
            values[key] = os.environ[env_name]

    db_path = Path(values["db_path"])
    if not db_path.is_absolute():
        db_path = PROJECT_ROOT / db_path
    return Config(db_path=db_path, host=str(values["host"]), port=int(values["port"]))
