"""模拟硬件上传数据（演示用）

没有真实传感器或树莓派时，运行本脚本模拟设备定时上报，
方便开发阶段查看网页效果。启动时会先回填一段历史数据，
让趋势图立刻有内容。

用法：
    python tools/demo_sender.py                          # 每 5 秒上报一次
    python tools/demo_sender.py --interval 10 --backfill 12
    python tools/demo_sender.py --count 50               # 上报 50 次后停止
    python tools/demo_sender.py --token 你的口令          # 服务器配置了 api_token 时
"""
import argparse
import json
import random
import time
import urllib.error
import urllib.request


def next_value(cur, center, lo, hi, noise):
    """随机游走：在当前值附近波动，并缓慢回归中心。"""
    cur = cur + random.uniform(-noise, noise) + (center - cur) * 0.05
    return round(max(lo, min(hi, cur)), 1)


def post(url, payload, token=""):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-API-Token"] = token
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status


def main():
    parser = argparse.ArgumentParser(description="模拟硬件向 Flask 后端上传环境数据")
    parser.add_argument("--host", default="http://127.0.0.1:5000", help="后端地址")
    parser.add_argument("--token", default="", help="上传口令（与 config/config.json 的 api_token 一致）")
    parser.add_argument("--interval", type=float, default=5.0, help="上报间隔（秒）")
    parser.add_argument("--backfill", type=float, default=12.0,
                        help="启动时回填最近多少小时的历史数据（0 表示关闭）")
    parser.add_argument("--count", type=int, default=0,
                        help="上报多少次后停止（0 表示一直运行）")
    args = parser.parse_args()

    url = args.host.rstrip("/") + "/api/data"
    temp, hum, soil = 25.0, 60.0, 55.0
    t = time.time()

    print(f"目标: {url}   间隔: {args.interval}s")
    if args.backfill > 0:
        n = int(args.backfill * 3600 / 60)
        print(f"回填最近 {args.backfill} 小时的历史数据（{n} 个点）…")
        for i in range(n, 0, -1):
            ts = int((t - i * 60) * 1000)
            temp = next_value(temp, 25.0, 15.0, 35.0, 0.4)
            hum = next_value(hum, 62.0, 40.0, 85.0, 1.5)
            soil = next_value(soil, 55.0, 30.0, 80.0, 0.8)
            post(url, {"ts": ts, "temperature": temp, "humidity": hum, "soil_moisture": soil}, args.token)
        print("回填完成，开始实时上报。")

    count = 0
    while args.count == 0 or count < args.count:
        temp = next_value(temp, 25.0, 15.0, 35.0, 0.3)
        hum = next_value(hum, 62.0, 40.0, 85.0, 1.2)
        soil = next_value(soil, 55.0, 30.0, 80.0, 0.6)
        payload = {"temperature": temp, "humidity": hum, "soil_moisture": soil}
        stamp = time.strftime("%H:%M:%S")
        try:
            code = post(url, payload, args.token)
            print(f"[{stamp}] POST {code}  {payload}")
        except urllib.error.URLError as e:
            print(f"[{stamp}] 上传失败: {e}（后端未启动，或 api_token 不正确？）")
        count += 1
        if args.count == 0 or count < args.count:
            time.sleep(args.interval)


if __name__ == "__main__":
    main()
