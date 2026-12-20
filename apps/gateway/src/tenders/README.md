# 会议标书资料库

Gateway 用 Node 24 自带的 SQLite 只读查询。数据库、原 ZIP 和维护脚本的 Python 依赖都无需进入客户端。三个 POST 接口共用现有 Gateway 认证，所有有效凭据可用。标书任务每账号最多 3 个、每进程最多 8 个，超限返回 429 和 `Retry-After`。

## 建库

在仓库根目录用安装了 `lxml` 和 `Pillow` 的 Python 3.10+ 运行。输出目录需已存在，输出文件名须未使用。命令中的路径为示例。

```sh
python3 scripts/build-tender-library.py 脱敏HTML正文_20份.zip /srv/tenders/tenders-001.sqlite
```

核对首批输出为 20 份、7,050 页、2,342 个表格、2,699 张 JPEG。后续使用累积 ZIP，保留旧文件的原始内容。分类目录为总包、搭建、设备，文件如 `设备/设备-18_脱敏.html`，封面项目编号沿用本批 BJJQ 格式。新文件和修订件跨分类从 21 续编。更新时用 `--previous` 指定最近发布过的完整库，回退后也用最新批次，以免复用编号。

```sh
python3 scripts/build-tender-library.py 累积资料.zip /srv/tenders/tenders-002.sqlite --previous /srv/tenders/tenders-001.sqlite
```

## 启用、切换与回退

将整个资料目录只读挂载到 Gateway，例如 `/srv/tenders:/data/tenders:ro`，设置 `CODEX_TENDER_DIRECTORY=/data/tenders`。确认容器进程能读取目录、库文件和指针。首次启用需加载新配置，后续只更新宿主机目录。不要覆盖正在使用的库或单独挂载指针文件。

核对新库后，在宿主机同一目录内原子替换 `CURRENT`。以下示例启用第一批，更新时改为新文件名，回退时填入上一批文件名。

```sh
cd /srv/tenders && printf '%s\n' tenders-001.sqlite > CURRENT.new && mv -f CURRENT.new CURRENT
```

每次查询读取指针。不存在或无法加载时标书接口返回 503，修正指针后下次查询即重试。用有效凭据向 `/gateway/tenders/v1/read` POST `{"doc":"设备-18","pages":[249]}` 应能读到“备用接收机”。向 `/gateway/tenders/v1/image` POST `{"doc":"搭建-10","p":398,"k":1}` 应得到 57,622 字节的 JPEG。
