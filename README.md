# 种植环境监测（Planting Monitor）

网页实时展示 **空气温度 / 空气湿度 / 土壤湿度**。数据由树莓派通过 HTTP 上传，
Flask 后端存入 SQLite，前端为无构建依赖的单页仪表盘：
自动刷新、1小时变化、趋势图（悬浮十字线/键盘操作）、数据表、深浅主题。

**移动端适配**：响应式布局，手机上图表自动缩小边距、减少刻度；
点按图表可固定显示某个时间点的数值，左右拖动可连续查看，
竖向滑动仍是正常滚页。支持添加到手机主屏幕（Chrome/Edge 菜单 →
"添加到主屏幕"，独立窗口运行），状态栏颜色跟随深浅主题。

## 项目结构

```
Planting-Testing/
├── config/
│   ├── config.example.json   # 配置模板（可提交到版本库）
│   └── config.json           # 实际配置：数据库、口令等（含敏感信息，勿提交）
├── server/                   # Flask 后端 + 网页
│   ├── app.py                # 数据接收 + 查询接口
│   ├── requirements.txt      # 仅依赖 flask
│   ├── templates/index.html
│   ├── static/               # style.css / app.js
│   └── tools/demo_sender.py  # 模拟硬件上传（无硬件时演示用）
└── raspberry_pi/             # 树莓派数据采集
    ├── sensor_upload.py      # DHT22 + 土壤湿度传感器采集上传
    └── requirements.txt
```

## 配置说明（config/config.json）

首次运行 `app.py` 时会自动根据 `config.example.json` 生成该文件。

| 字段 | 说明 |
|---|---|
| `server.host` / `server.port` | 后端监听地址与端口（`0.0.0.0` 表示允许局域网访问） |
| `server.debug` | Flask 调试模式，开发时可设 `true` |
| `database.type` / `database.path` | 数据库类型与文件路径（SQLite，文件在 `server/` 下） |
| `database.password` | **SQLite 无需密码，此字段为将来切换 MySQL 等数据库预留**，密码类信息统一放这里 |
| `database.retention_days` | 数据保留天数，过期自动清理 |
| `database.max_points` | 返回网页的历史点数上限（超出自动降采样） |
| `api_token` | 硬件上传口令：非空时上传必须携带，建议局域网也设置一个 |

`config.json` 已被 `.gitignore` 排除，不会把密码提交到版本库。

## 快速开始（无硬件也能先看效果）

```bash
# 1. 安装依赖
pip install -r server/requirements.txt

# 2. 启动后端
cd server
python app.py

# 3. 浏览器打开 http://localhost:5000

# 4. 另开一个终端，模拟硬件上报数据
python server/tools/demo_sender.py
```

`demo_sender.py` 启动时会回填最近 12 小时的历史数据，趋势图立刻有内容。
如果配置了 `api_token`，用 `--token 你的口令` 运行。

## 接入树莓派

| 树莓派引脚 | 连接 |
|---|---|
| GPIO4 | DHT22 数据脚（需 4.7kΩ 上拉电阻） |
| 3V3 / GND | DHT22、MCP3008 的电源 |
| SCLK(23) / MISO(21) / MOSI(19) | MCP3008 的 CLK / DOUT / DIN |
| GPIO8 (SPI CE0) | MCP3008 片选 CS |
| MCP3008 CH0 | 电容式土壤湿度传感器信号脚 |

1. 启用 SPI：`sudo raspi-config` → Interface Options → SPI → Yes
2. `pip3 install -r raspberry_pi/requirements.txt`
3. 修改 `raspberry_pi/sensor_upload.py` 顶部的 `SERVER_URL`（电脑局域网 IP）和 `API_TOKEN`
4. 标定土壤传感器（**必须**）：
   ```bash
   python3 sensor_upload.py --calibrate   # 记录空气中和水中的电压
   ```
   把两个电压填进脚本顶部的 `SOIL_DRY_VOLTAGE` / `SOIL_WET_VOLTAGE`
5. 运行：`python3 sensor_upload.py`（每分钟上传一次；`--once` 测试单次）
6. 可选开机自启：`crontab -e` 添加
   `@reboot sleep 30 && /usr/bin/python3 /home/pi/planting/raspberry_pi/sensor_upload.py >> /home/pi/planting.log 2>&1`

**Windows 注意**：首次运行 `app.py` 时如果弹出防火墙提示，请选择"允许访问"，
否则树莓派无法连上电脑。

## HTTP 接口

### 上传数据（树莓派用）

```
POST /api/data
Content-Type: application/json
X-API-Token: 你的口令          # 仅当 config.json 配置了 api_token 时需要

{"temperature": 25.4, "humidity": 62.1, "soil_moisture": 48.7}
```

- 字段别名：`temp` / `hum` / `soil` 也可用
- 可选字段 `ts`：毫秒时间戳，不传则用服务器时间；`token` 字段可代替请求头
- 校验范围：温度 -40~85 ℃，湿度/土壤湿度 0~100 %，超出返回 400

### 查询数据（网页用）

```
GET /api/data?hours=24
```

返回最近 N 小时的数据：`now`（最新一条）+ `history`（按时间排序的数组）。

## 其他说明

- 数据存在 `server/readings.db`（SQLite），保留天数见配置文件
- 接口建议配置 `api_token` 并仅在局域网内使用；暴露公网前请自行加认证与 HTTPS
