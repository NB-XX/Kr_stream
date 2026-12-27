# SOOP 直播从头下载器

从开播起点下载正在直播的 SOOP 直播（基于 SOOP Catch 归档流），追上实时进度后持续拉取新分片，下播或按 `Ctrl+C` 时使用 FFmpeg 无损封装为 MP4 或 MKV。

## 环境要求

- Python 3.10+
- FFmpeg（需在 `PATH` 中）
- 依赖安装：

```bash
pip install -r downloader/requirements.txt
```

## 登录凭证

SOOP 的 Catch 归档接口要求登录态，可通过以下任一方式提供（按优先级排列）：

1. `--cookie "UserTicket=...; AuthTicket=..."`（或环境变量 `SOOP_COOKIE`）
2. `--cookies cookies.txt`（支持 Netscape `cookies.txt` 或单行 `k=v; ...` 文本）
3. `--username <账号> --password <密码>`（或环境变量 `SOOP_USER` / `SOOP_PASS`，可搭配 `--save-cookies cookies.txt` 缓存登录态）
4. `--cookies-from-browser firefox`（支持 `chrome` / `edge` / `firefox` / `brave` / `whale`；Windows 上新版 Chrome/Edge 若因 App-Bound 加密无法解密，请改用 Firefox 或导出 `cookies.txt`）

## 用法示例

```bash
# 查看直播状态与 Catch 归档可用性
python downloader/soop_live_dl.py https://play.sooplive.com/gosegu2/299563851 --info-only

# 从头下载并持续追录到下播或 Ctrl+C
python downloader/soop_live_dl.py https://play.sooplive.com/gosegu2/299563851 --cookies cookies.txt

# 指定输出目录、清晰度与并发数
python downloader/soop_live_dl.py https://play.sooplive.com/gosegu2/299563851 --cookies cookies.txt -o ./downloads -q 1080p -w 12

# 仅下载开播至今已生成的归档，完成后立即退出
python downloader/soop_live_dl.py https://play.sooplive.com/gosegu2/299563851 --cookies cookies.txt --snapshot

# 输出为 MKV（对长时间录制中断更宽容）
python downloader/soop_live_dl.py https://play.sooplive.com/gosegu2/299563851 --cookies cookies.txt --format mkv

# 若该直播间未开启 Catch 归档，允许回退为从当前直播边缘开始录制
python downloader/soop_live_dl.py https://play.sooplive.com/gosegu2/299563851 --fallback-live
```

## 常用参数

| 参数 | 说明 |
| --- | --- |
| `-o, --output` | 输出文件路径或目录（默认当前目录） |
| `--format` | 容器格式：`mp4`（默认）或 `mkv` |
| `-q, --quality` | 清晰度：`best` / `original` / `1440p` / `1080p` / `720p` / `540p` / `360p` |
| `-w, --workers` | 分片并发线程数（默认 `12`） |
| `--poll-interval` | 追录新归档分片的轮询间隔秒数（默认 `10`） |
| `--snapshot` | 仅下载至今归档，不持续追录 |
| `--info-only` | 仅打印直播与归档信息 |
| `--no-resume` | 忽略已有 `.soop_work_*` 断点目录，重新下载 |
| `--keep-temp` | 封装完成后保留 `.soop_work_*` 临时目录 |
| `--room-password` | 密码房密码 |
| `--proxy` | 显式 HTTP/HTTPS/SOCKS 代理地址 |
| `--fallback-live` | Catch 不可用时回退录制当前实时流 |
| `--idle-timeout` | 无新分片最长等待秒数（默认 `600`） |

## 停止与断点续传

- 按一次 `Ctrl+C`：完成当前已下载分片写入并立即调用 FFmpeg 无损封装输出文件。
- 再按一次 `Ctrl+C`：强制退出并保留 `.soop_work_<主播>_<场次>` 目录；之后用相同命令重跑会自动从断点续传。

## 测试

```bash
python -m unittest discover -s downloader/tests -v
```
