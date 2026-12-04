# 夜航泊位的踏板见证与登船窗口

旧城河岸有两处泊位。潮位高度以岸侧基准为零，踏板运行中不能提供通行路径。 `site/contract.json` 为场地和设备资料，`site/capture.ndjson` 是现场接线台的合成录入记录。`site/desk-requests.json` 收录现场人员的来件，供选择相同场地的办理对象。资料中的名称、测量值和设备标识均为合成内容。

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

