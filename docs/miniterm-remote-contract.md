# MiniTerm Remote 本机试验契约 v0

仅适用于本仓库的隔离试验。Node 在 127.0.0.1 随机端口提供页面和 HTTP，Rust 进程只通过父子进程标准流收发逐行 JSON，没有监听端口。中转可见明文和临时凭据，禁止转发、部署或接入真实用户终端。以后接入 AgentHub 时需替换传输和身份层。

## 身份与会话

两个页面分别使用启动时生成的 mac、phone 单次链接。片段仅供页面读入内存，随即清除。使用同源 POST /rpc、application/json 和 Authorization Bearer 传递配对码，正文为 `{"op":"pair"}`。返回 role、key，后续只用 key 作 Bearer。由中转覆盖 role。错误凭据、重复配对、错误 Origin 或 Host 返回 HTTP 403。试验最多 15 分钟，重启后所有标识作废。凭据不持久化，刷新页面需要重新开始试验。

- list 返回当前活进程数组。手机仅能看已共享项。每项含 id（随机实例）、pid、ptyId、projectId、project、directory（目录末段）、tabId、tab、paneId、pane、split、agent、shared、online、writable。online 表示手机最近两秒读取过这个实例。
- 除 list、pair、unpair 外都传 id。只按实例 id 路由，禁止以 PID、分屏号或数字 ptyId 重试。退出后返回 expired。切换视图不调用 Mac 焦点、布局或 resize 接口。
- Mac 使用 share 打开只读共享，pause 隐藏并撤销输入，allow 在手机已连接且本地无未提交行时授权 60 秒，readonly 收回输入，unpair 解除整个手机配对并关闭共享。Mac 输入优先收回授权。试验仅支持一个手机角色。

## 输出与输入

read 携带 after（上次成功渲染的 seq，初次为 0）。返回 seq、data、reset、rows、cols、grant、ack。data 是截至 seq 的新输出，保留 ANSI。按实例分别维护游标，串行读取。窗口上限 256 KiB 或 2048 个块。reset 为真时丢弃原画面、提示截断并重放保留尾部，无法还原窗口以前的完整屏幕状态。手机只按主端尺寸渲染。断线超过两秒需要重新授权输入。

手机 input 传 id、grant、event、data。每次授权生成新 grant，event 从 1 连续递增，成功返回 ack，重复返回当前 ack 与 duplicate，跳号返回 gap。发送失败时核对画面，不离线缓存或自动重发。Mac 的 input 只需 id、data。每次最多 1024 字节。业务拒绝返回带 error 字段的对象，包括 hidden、readonly、stale、offline、local-input、expired 等。

## 上线前置工作

Mac 需主动出站连接。采用成熟库完成设备身份验证、端到端加密、会话绑定、抗重放、凭据轮换和撤销。中转不得接触终端明文和密钥。配对独立于看板和聊天权限。生产实现还需隔离慢消费者、处理不同终端模式下的输入冲突、生成可验证的屏幕快照。不可把测试脚本的清行逻辑直接用于真正的交互式程序。
