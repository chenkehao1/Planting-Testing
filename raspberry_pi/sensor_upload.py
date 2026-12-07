"""树莓派数据采集与上传脚本

传感器：
  - DHT22 空气温湿度传感器        -> GPIO4（数据脚，需 4.7kΩ 上拉电阻）
  - 电容式土壤湿度传感器          -> MCP3008 (SPI) 通道 CH0

用法：
  python3 sensor_upload.py              # 持续采集并定时上传
  python3 sensor_upload.py --once       # 采集一次并上传后退出（测试用）
  python3 sensor_upload.py --calibrate  # 连续打印原始电压（土壤传感器标定用）

依赖：
  pip3 install -r requirements.txt
  树莓派系统需启用 SPI：sudo raspi-config -> Interface Options -> SPI -> Yes

标定土壤传感器（必须）：
  1. python3 sensor_upload.py --calibrate
  2. 传感器悬空放在空气中，记下电压（填入 SOIL_DRY_VOLTAGE）
  3. 传感器插入一杯水中（注意只浸探头，别浸电路板），记下电压（填入 SOIL_WET_VOLTAGE）
"""
import argparse
import json
import time
import urllib.error
import urllib.request

import adafruit_dht
import board
import busio
import digitalio
import adafruit_mcp3xxx.mcp3008 as MCP
from adafruit_mcp3xxx.analog_in import AnalogIn

# ================= 配置（必改） =================
# Flask 所在电脑的局域网 IP（在电脑上执行 ipconfig 查看）
SERVER_URL = "http://192.168.1.100:5000/api/data"
# 与电脑上 config/config.json 里的 api_token 保持一致（未设置则留空）
API_TOKEN = ""
UPLOAD_INTERVAL = 60   # 上传间隔（秒）
# ================================================

# ============ 传感器引脚 / 土壤标定值 ============
DHT_PIN = board.D4                 # DHT22 数据脚 -> GPIO4
MCP_CS = board.D8                  # MCP3008 片选 -> GPIO8 (SPI CE0)
SOIL_DRY_VOLTAGE = 2.9             # 土壤传感器完全干燥时的输出电压（需标定）
SOIL_WET_VOLTAGE = 1.3             # 土壤传感器完全浸湿时的输出电压（需标定）
# ================================================


def read_dht(dht, retries=3):
    """读取 DHT22，失败自动重试；返回 (温度, 湿度) 或 (None, None)。"""
    for _ in range(retries):
        try:
            temp = dht.temperature
            hum = dht.humidity
            if temp is not None and hum is not None:
                return temp, hum
        except RuntimeError:
            pass
        time.sleep(2)
    return None, None


def soil_percent(voltage):
    """把土壤传感器电压线性映射到 0~100%（电压越低越湿）。"""
    pct = (SOIL_DRY_VOLTAGE - voltage) * 100.0 / (SOIL_DRY_VOLTAGE - SOIL_WET_VOLTAGE)
    return round(max(0.0, min(100.0, pct)), 1)


def post(url, payload, token):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-API-Token"] = token
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"), headers=headers
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status


def build_sensors():
    """初始化 DHT22 与 MCP3008。"""
    dht = adafruit_dht.DHT22(DHT_PIN, use_pulseio=False)
    spi = busio.SPI(clock=board.SCK, MISO=board.MISO, MOSI=board.MOSI)
    cs = digitalio.DigitalInOut(MCP_CS)
    mcp = MCP.MCP3008(spi, cs)
    soil_ch = AnalogIn(mcp, MCP.P0)
    return dht, soil_ch


def take_reading(dht, soil_ch):
    """采集一次：返回 (温度, 湿度, 土壤电压, 土壤湿度%)。"""
    temp, hum = read_dht(dht)
    voltage = soil_ch.voltage
    soil = soil_percent(voltage) if temp is not None else None
    return temp, hum, voltage, soil


def run_calibrate(dht, soil_ch):
    """标定模式：每 2 秒打印一次原始读数，不联网。"""
    print("标定模式：每 2 秒打印一次。先把土壤传感器放空气中记录电压，")
    print("再插入水中记录电压，最后把两个值填入脚本顶部的 SOIL_DRY_VOLTAGE / SOIL_WET_VOLTAGE。\n")
    try:
        while True:
            temp, hum, voltage, _ = take_reading(dht, soil_ch)
            stamp = time.strftime("%H:%M:%S")
            if temp is not None:
                print(f"[{stamp}] 土壤电压: {voltage:.3f} V  空气温度: {temp:.1f}°C  空气湿度: {hum:.1f}%")
            else:
                print(f"[{stamp}] 土壤电压: {voltage:.3f} V  DHT22 读取失败")
            time.sleep(2)
    except KeyboardInterrupt:
        print("\n已退出标定模式。")


def run_loop(dht, soil_ch, once):
    """采集并上传；once=True 时只执行一次。"""
    while True:
        temp, hum, voltage, soil = take_reading(dht, soil_ch)
        if temp is None:
            print(f"[{time.strftime('%H:%M:%S')}] DHT22 读取失败，跳过本次上传")
        else:
            payload = {"temperature": round(temp, 1), "humidity": round(hum, 1), "soil_moisture": soil}
            try:
                code = post(SERVER_URL, payload, API_TOKEN)
                print(f"[{time.strftime('%H:%M:%S')}] POST {code}  {payload}")
            except urllib.error.URLError as e:
                print(f"[{time.strftime('%H:%M:%S')}] 上传失败: {e}（检查 SERVER_URL / 网络 / api_token）")
        if once:
            break
        time.sleep(UPLOAD_INTERVAL)


def main():
    parser = argparse.ArgumentParser(description="树莓派环境数据采集与上传")
    parser.add_argument("--once", action="store_true", help="采集一次并上传后退出")
    parser.add_argument("--calibrate", action="store_true",
                        help="连续打印原始电压，用于标定土壤传感器")
    args = parser.parse_args()

    dht, soil_ch = build_sensors()
    try:
        if args.calibrate:
            run_calibrate(dht, soil_ch)
        else:
            run_loop(dht, soil_ch, once=args.once)
    finally:
        dht.exit()


if __name__ == "__main__":
    main()
