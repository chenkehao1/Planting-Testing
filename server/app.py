"""种植环境监测 - Flask 后端

- 接收树莓派等硬件通过 HTTP POST 上传的传感器数据（空气温度/空气湿度/土壤湿度）
- 数据存入本地 SQLite（server/readings.db），保留天数等配置见 config/config.json
- 为网页提供查询接口

运行：在 server/ 目录下执行 python app.py（或 python server/app.py）
"""
import json
import secrets
import shutil
import sqlite3
import threading
import time
from copy import deepcopy
from pathlib import Path

from flask import Flask, jsonify, render_template, request

BASE_DIR = Path(__file__).resolve().parent          # server/
CONFIG_DIR = BASE_DIR.parent / "config"             # 项目根目录/config/
CONFIG_PATH = CONFIG_DIR / "config.json"
EXAMPLE_PATH = CONFIG_DIR / "config.example.json"

# 内置默认值：config.json 缺失或读取失败时使用
DEFAULTS = {
    "server": {"host": "0.0.0.0", "port": 5000, "debug": False},
    "database": {
        "type": "sqlite",
        "path": "readings.db",
        # SQLite 无需密码；password 字段为将来切换 MySQL 等数据库预留
        "password": "",
        "retention_days": 30,   # 数据保留天数
        "max_points": 600,      # 返回给网页的历史点数上限（超出自动降采样）
    },
    # 硬件上传口令：非空时 POST /api/data 必须携带（请求头 X-API-Token 或字段 token）
    "api_token": "",
}

# 数据合法性范围（超出视为传感器接线错误或异常值，直接拒绝）
LIMITS = {
    "temperature": (-40.0, 85.0),
    "humidity": (0.0, 100.0),
    "soil_moisture": (0.0, 100.0),
}

# 字段别名：兼容不同硬件的命名习惯
ALIASES = {
    "temperature": ("temperature", "temp"),
    "humidity": ("humidity", "hum"),
    "soil_moisture": ("soil_moisture", "soil", "soilmoisture"),
}

app = Flask(__name__)
app.json.ensure_ascii = False

_db_lock = threading.Lock()


def load_config():
    """加载 config/config.json；文件不存在时从示例复制创建，读取失败则用默认值。"""
    if not CONFIG_PATH.exists():
        try:
            CONFIG_DIR.mkdir(parents=True, exist_ok=True)
            if EXAMPLE_PATH.exists():
                shutil.copyfile(EXAMPLE_PATH, CONFIG_PATH)
                print(f"已根据示例创建配置文件: {CONFIG_PATH}")
            else:
                CONFIG_PATH.write_text(
                    json.dumps(DEFAULTS, ensure_ascii=False, indent=2), encoding="utf-8"
                )
                print(f"已生成默认配置文件: {CONFIG_PATH}")
        except OSError as e:
            print(f"创建配置文件失败（{e}），使用内置默认值")
            return deepcopy(DEFAULTS)

    try:
        raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        print(f"配置文件读取失败（{e}），使用内置默认值")
        return deepcopy(DEFAULTS)

    cfg = deepcopy(DEFAULTS)
    for section, values in raw.items():
        if isinstance(values, dict) and isinstance(cfg.get(section), dict):
            cfg[section].update(values)
        else:
            cfg[section] = values
    return cfg


CONFIG = load_config()
DB_PATH = (BASE_DIR / CONFIG["database"]["path"]).resolve()
KEEP_DAYS = float(CONFIG["database"]["retention_days"])
MAX_POINTS = int(CONFIG["database"]["max_points"])


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


class db:
    """连接上下文管理器：自动加锁、提交/回滚、关闭。"""

    def __enter__(self):
        _db_lock.acquire()
        self.conn = get_db()
        return self.conn

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                self.conn.commit()
            else:
                self.conn.rollback()
        finally:
            self.conn.close()
            _db_lock.release()


def init_db():
    with db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS readings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,           -- 时间戳（毫秒）
                temperature REAL NOT NULL,     -- 空气温度 ℃
                humidity REAL NOT NULL,        -- 空气湿度 %
                soil_moisture REAL NOT NULL    -- 土壤湿度 %
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_readings_ts ON readings(ts)")
        # 清理过期数据
        cutoff = int(time.time() * 1000) - int(KEEP_DAYS * 86400_000)
        conn.execute("DELETE FROM readings WHERE ts < ?", (cutoff,))


def extract_value(payload, field):
    """从请求中取出字段值并校验；非法时返回 (None, 错误信息)。"""
    names = ALIASES[field]
    value = None
    for name in names:
        if name in payload:
            value = payload[name]
            break
    if value is None:
        return None, f"缺少字段 {names[0]}（可用别名：{'/'.join(names)}）"
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None, f"字段 {names[0]} 必须是数字"
    lo, hi = LIMITS[field]
    if not (lo <= value <= hi):
        return None, f"字段 {names[0]} 超出合理范围 [{lo}, {hi}]"
    return round(float(value), 1), None


def token_ok(payload):
    """校验上传口令；未配置口令时放行。"""
    token = str(CONFIG.get("api_token", "") or "")
    if not token:
        return True
    supplied = request.headers.get("X-API-Token") or payload.get("token")
    return bool(supplied) and secrets.compare_digest(str(supplied), token)


@app.post("/api/data")
def upload_data():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return (
            jsonify(
                {
                    "error": '请求体必须是 JSON 对象，例如 '
                    '{"temperature": 25.4, "humidity": 62.1, "soil_moisture": 48.7}'
                }
            ),
            400,
        )
    if not token_ok(payload):
        return jsonify({"error": "api_token 无效，请检查 config/config.json 与硬件配置"}), 401

    values = {}
    for field in ("temperature", "humidity", "soil_moisture"):
        value, err = extract_value(payload, field)
        if err:
            return jsonify({"error": err}), 400
        values[field] = value

    ts = payload.get("ts")
    if ts is None:
        ts = int(time.time() * 1000)
    elif isinstance(ts, bool) or not isinstance(ts, (int, float)):
        return jsonify({"error": "字段 ts 必须是数字（毫秒时间戳）"}), 400
    ts = int(ts)

    with db() as conn:
        conn.execute(
            "INSERT INTO readings (ts, temperature, humidity, soil_moisture) "
            "VALUES (?, ?, ?, ?)",
            (ts, values["temperature"], values["humidity"], values["soil_moisture"]),
        )
    return jsonify({"ok": True, "saved": {"ts": ts, **values}}), 201


@app.get("/api/data")
def get_data():
    try:
        hours = float(request.args.get("hours", 24))
    except ValueError:
        return jsonify({"error": "hours 参数必须是数字"}), 400
    hours = min(max(hours, 0.1), KEEP_DAYS * 24)

    start = int(time.time() * 1000) - int(hours * 3600_000)
    with db() as conn:
        rows = conn.execute(
            "SELECT ts, temperature, humidity, soil_moisture "
            "FROM readings WHERE ts >= ? ORDER BY ts",
            (start,),
        ).fetchall()
    history = [dict(row) for row in rows]
    total = len(history)
    if total > MAX_POINTS:
        history = downsample(history, MAX_POINTS)

    return jsonify(
        {
            "now": history[-1] if history else None,
            "history": history,
            "window_hours": hours,
            "total_points": total,
            "downsampled": total > MAX_POINTS,
        }
    )


def downsample(rows, limit):
    """按时间分桶取平均，把 rows 压缩到 limit 个点（保留末点原值）。"""
    n = len(rows)
    if n <= limit:
        return rows
    bucket = n / limit
    out = []
    i = 0.0
    while len(out) < limit and int(i) < n:
        j = min(n, int(i + bucket))
        chunk = rows[int(i):max(int(i) + 1, j)]
        out.append(
            {
                "ts": chunk[-1]["ts"],
                "temperature": round(sum(r["temperature"] for r in chunk) / len(chunk), 1),
                "humidity": round(sum(r["humidity"] for r in chunk) / len(chunk), 1),
                "soil_moisture": round(sum(r["soil_moisture"] for r in chunk) / len(chunk), 1),
            }
        )
        i += bucket
    if out and out[-1]["ts"] != rows[-1]["ts"]:
        out[-1] = rows[-1]
    return out


@app.get("/")
def index():
    return render_template("index.html")


if __name__ == "__main__":
    init_db()
    srv = CONFIG["server"]
    app.run(
        host=srv.get("host", "0.0.0.0"),
        port=int(srv.get("port", 5000)),
        debug=bool(srv.get("debug", False)),
    )
