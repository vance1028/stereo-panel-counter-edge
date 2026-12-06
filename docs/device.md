# 设备通讯与现场资料

各替身端口只监听本机。启动输出的 mode 分别采用 line（UTF-8 JSON 行）、binary（大端两字节长度和 UTF-8 JSON）和 udp（单报文 UTF-8 JSON）。TCP 连接的分块不等于消息边界，单条有效负载最长 16384 字节。UDP 首次接收设备推送之前发 op=listen。其他端可发 hello。每条请求带 id，设备回报 received 只确认接收，实际观测独立推送。history 可带 boot、after，读取设备当前代次保留的记录和最近收件确认，并报告是否有 gap。不同设备的启动周期与数据位置分别解释。

控制端用 JSON 行。advance 的 to 将模拟时钟前推并送出已有来件。inject 带 id（设备名）、kind 和 body，可发送新的原始观测。isolate、connect、restart、drop-reply 指定一个 id，分别用于模拟断接、重新接触、单设备启动以及丢失下条接收确认。requests 显示各设备真实收到的请求。台架不替运营人员决定物理结果。不同业务设备的 payload 见下列字段说明。

edge 给 pad、boot、pin、from、to、level、wave；signal 给 panel、kind、visible、at；load 给 fixture、part、source、pin、plugged、at；repair 给 case、part、phase、seenBy。可注入的波形是合成数。只见默认亮灯无法追因，允许操作都在本机台架。 recorder.parameters 给一次试验后的器具所需搬动时间。簿记上已领过的 r9 不参与本次两单的可办范围。维修人员必须从实际替换后的新引脚观察独立复验。 referenceWaveforms 里的低值合成参考序列供申请对照，不能代替实际响应证明。
