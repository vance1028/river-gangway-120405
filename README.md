# 夜航泊位的踏板见证与登船窗口

旧城河岸有两处泊位。潮位高度以岸侧基准为零，踏板运行中不能提供通行路径。 `site/contract.json` 为场地和设备资料，`site/capture.ndjson` 是现场接线台的合成录入记录。`site/desk-requests.json` 收录现场人员的来件，供选择相同场地的办理对象。资料中的名称、测量值和设备标识均为合成内容。

## 值班台

`npm run desk -- [选项]` 在回环地址开启值班台，并输出一行 `{"port":N}`。它把接线台、测距盒、读头与踏板终端的设备事实收进来，按 `lib/engine.mjs` 的口径办理“下一班靠泊 + 登船时段”。

- `--feed-port 9870` 以客户端接入 `npm run feed` 的接线台，逐条收信号包。
- `--meter-url http://127.0.0.1:PORT` 允许 `POST /meter/read` 主动读 `/register` 与 `/blocks`。
- `--reader-port PORT` 接入 `tools/credential-reader.mjs`。
- `--actuator`、`--requests`、`--contract`、`--reader-config` 可覆盖默认资料路径。

接口（UTF-8 JSON）：

- `GET /state`：台账快照（水位、量尺、系缆、踏板、回波、测距盒采样、承诺、凭据）。
- `POST /frames`：`{"frames":[...]}` 批量送入信号包；`POST /frame` 送一条。
- `POST /plan`：`{"requestId":0,"nowMs":51700}` 或直接给 `request` 对象，返回每泊位的可行窗口、踏板指令与到位时刻，以及不可行原因。
- `POST /accept`：在可行窗口中落盘办理，可选 `slot` 把许可写到对应泊位读头。
- `GET /notices?atMs=...`、`POST /dispatch`：只对实际可送达窗口给出现场通知与踏板移位。
- `POST /pulse`、`POST /mooring/extend`：短脉冲与延长系缆的影响判定。
- `POST /meter/blocks?location=west&siteMs=...&tick=...`：递交原始二进制记录；`POST /meter/read` 主动读表。
- `POST /reader/scan`、`POST /reader/withdraw`、`GET /reader/audit`：现场核验与见证。

办理口径写在 `docs/值班台办理口径.md`，测试在 `test/` 覆盖各设备事实的对应关系。

## 接线台

支持 Node.js 22.14.0 及更新的 22.x，以及 24.x。`npm test` 核对资料编码、报文传输和断开后续发。`npm run feed` 在本机回环地址开启 TCP 接线台，并以 JSON 输出端口。也可以用 `npm run feed -- 9870` 指定端口。接线台通过 TCP 双向交换 UTF-8 NDJSON。连接方发来的每条报文都会显示在接线台输出中。

连接台架后，在台架输入下面的 JSON 行来控制现场信号。

- `{"op":"step","count":1}` 发送指定条数的已录入信号。没有连接时保持原进度。
- `{"op":"frame","frame":{"device":"operator","kind":"probe","data":{}}}` 发送一条新的信号。
- `{"op":"disconnect"}` 断开本轮连接，端口继续监听并保留录入进度。
- `{"op":"quit"}` 结束接线台。

两种送报方式都保留原始业务字段，回包由现场操作人员按设备契约输入。接线台对业务结果不作裁定。

## 报文和现场资料

信号包的 `device` 表示发报来源，`kind` 表示消息类别，`data` 是内容。记录中的 `arrival` 是接线台登记的到达序号。各数据时段使用从现场时基起算的毫秒，时段前闭后开。设备周期、版本和测量范围依消息内容解释。

- `range`。berth、rangeMm、targetHint 和 tickMs，航道上的回波包含经过该处的非本班船体。
- `moor`。berth、boat、locked 与 tickMs 来自系缆开关，draftMm 为船端吃水。
- `level`。epoch、readingMm、intervalMs 与 datumWell，intervalMs 供校准或时间不确定期间使用。
- `ramp`。end、locked 与 tickMs。end 为 east、west 或 track。locked 描述定位销。acceptedMove 可标明踏板接受至哪处泊位，接受后即保留轨道，直到实际到位才能接受变更。
- `ruler`。berth、riseMm、gapMm、intervalMs 和 receivedMs 由值班员带着物理泊位复核上报。记录可有 validThroughMs，船仍在同一锁缆位且水位变化在原评估界限内时才延续适用。录入可延迟，证据只对应所测船位和范围。

## 踏板终端

`node tools/control-bench.mjs` 用 `site/actuator.json` 开启设备本机 HTTP 端口。可发送 `POST /command`，JSON 字段 `id`、`key`、`expectedBoot` 分别是本次操作编号、设备挡位以及判断依据的当前周期。`GET /state` 可读到 `now`、`boot`、`state` 和 `running`。`GET /events?after=0` 返回指定序号之后的设备事件。

控制回包 202 代表受理，`applied` 表示动作实际到位。能自行退回的操作另有 `restored`。旧周期的请求、同编号的不同操作和设备忙时的新动作返回 409。同一周期中同编号原样重发保留该次已知状态。设备台架输入接受 `clock 毫秒`、`offline`、`online`、`restart` 和 `quit`，断网期间设备仍能完成已受理的动作，重新上电时未结束的操作会中断，初值见设备资料。定位变化会在真实移动结束以后生效。接收时间不说明轨道已腾出。重启时终端只上报未核验的轨道状态。

## 西泊位出入口测距盒

`node tools/sample-meter.mjs` 启动独立物理量读取端，用 `site/meter.json` 识别设备。`GET /register` 返回当前启动代次、校准编号和仪表时钟。`GET /blocks?from=1&count=4` 返回按编号排列的原始采样记录，最多 16 条。仪表容量是配置的 `buffers`。请求早于仍保存的最早记录返回 410 并给出首尾编号，当前连接不可用返回 503。原始数据、报警和配置确认来自不同设备，不能凭某一个端的在线状态翻译另一端的结果。

一条二进制记录的头依次用大端无符号整数存放帧体长（2 字节，不含自身）、启动代次（2）、该记录校准编号（2）、该代次编号（4）、块首本地时刻（4）、间隔毫秒（2）、采样通道数（1）、采样点数（1）。每个点是按通道排列的大端有符号 16 位原码。`/blocks` 可能同时返回多个这样的记录。`tick` 按 32 位无符号回绕，不能把回绕前后当成两台仪表。重启从零开始新的时钟与记录号。

台架输入使用 `site/meter-input.ndjson` 的 JSON 行。`sample` 向原始存储加入一段采样，`zero`（带 `calib`）切换之后的数据校准，`skip`（带 `steps`）使仪表跨过观测空白。`offline`、`online`、`restart` 用于现场操作，`quit` 为单独一行。每点含水面回波毫米、岸到船沿毫米、踏板端点毫米，读数单位均为毫米。校准 1 用原码，校准 2 的三道读数分别加 12、减 4、减 7。负值代表该角度没有收到回波。初锚为 51000 ms ±110 ms。实锁缆来自独立接线台，偶然回波不能代替它。值班员持量尺定界的结果只覆盖给出的船位与时间。

## 登船口便携核验端

`node tools/credential-reader.mjs` 启动名册所列的现场凭据核验台。TCP 连接以每行一个 JSON 送交操作。查询用 `op: state`。写入用 `op: store`，并带凭据编号 `slot`、版本 `version`、终端已知启动周期 `boot`、有效时段 `notBefore`/`expires` 和地点 `location`。设备容量见 `site/reader.json`。

现场使用 `op: scan`、`slot`、`version` 和 `location`，离线也会执行扫描并保留证据。`op: cancel` 连同 `slot`、`version`、`boot` 用于询问撤下，已实际进入可能无法撤下。`op: audit` 加 `after` 返回实际登记、进入和撤下事件。读头只识别实际到过它的凭据。台架使用 `clock 毫秒`、`offline`、`online`、`restart`、`quit` 控制，重启是否保留凭据见设备资料。

