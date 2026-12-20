"""Run the app: python -m app"""

import uvicorn

from .config import load_config
from .main import create_app


def main() -> None:
    config = load_config()
    print(f"Home Budget: database {config.db_path}, listening on http://{config.host}:{config.port}")
    uvicorn.run(create_app(config), host=config.host, port=config.port, log_level="info")


if __name__ == "__main__":
    main()
