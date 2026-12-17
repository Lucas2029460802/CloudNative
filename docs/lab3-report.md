# 实验三报告：场地预约系统可观测性实践

《CS30074 云原生软件技术》课程实验三

| 项目     | 内容                                                                |
| -------- | ------------------------------------------------------------------- |
| 小组成员 | 彭知书（23300660010）、黄泓力（24340240003）、郑皓名（23340240063） |
| 代码仓库 | <https://github.com/Lucas2029460802/CloudNative>                    |
| 报告日期 | 2026 年 12 月 17 日                                                 |

## 概览

本实验在 Lab 2 的单节点 minikube 集群上部署了 kube-prometheus-stack，对场地预约系统的 API、数据库、前端及定时报告任务建立指标采集、可视化与告警。四项观测实验的结果呈现明显分化：正常负载均匀分布在 3 个 API 副本上；删除单个 API Pod 在 3 秒内自动补齐且客户端零失败；将数据库缩容至 0 持续 3 分钟则导致客户端 460 次请求失败，而 5xx 比例面板和错误率告警却没有产生任何异常曲线，最终靠工作负载就绪副本数与请求速率骤降才暴露根因。

| 实验要求 | 对应位置 | 覆盖内容 |
| -------- | -------- | -------- |
| 实验环境与组件版本 | 第 1 节 | 主机与单节点集群规格、各组件版本及安装状态 |
| 可观测性架构与部署 | 图 1、图 2、第 2 节 | 完整架构与观测数据流、Helm 部署、命名空间、访问方式与本地裁剪 |
| 指标接入与采集 | 图 3、第 3 节 | OpenTelemetry 接入、独立指标端口、业务计数器、指标清单与 ServiceMonitor |
| Grafana Dashboard 与告警 | 图 4、第 4 节 | 12 个面板的 PromQL 与实测结果、计算口径、时间窗口、资源映射与告警规则 |
| 实验 A：正常业务负载 | 图 5、图 6、第 5.1 节 | k6 负载下的请求速率、副本分担、409 比例、P95 延迟与资源变化 |
| 实验 B：Kubernetes 工作负载 | 图 7、第 5.2 节 | 副本数与 `kubectl` 对照、手动报告 Job 及 CronJob 调度验证 |
| 实验 C：故障注入与恢复 | 图 8–图 10、第 5.3–5.4 节 | 删除单个 API Pod、数据库缩容至 0 的时间线、指标表现与告警分析 |
| 总结与反思 | 第 6 节 | Dashboard 能力边界、日志与追踪的补充价值、最有用的面板 |
| 小组分工与问题解决 | 第 7 节 | 成员职责与代表提交记录、主要问题原因与解决过程 |

<div style="break-before: page"></div>

<img src="report-assets/diagrams/lab3-architecture.png" alt="Lab 3 完整系统架构" style="width: 86%; max-height: none">

图 1 Lab 3 完整系统架构\
灰色实线：应用流量、SQL 读写、Job 创建与日志采集；青色线：Prometheus 每 15 秒拉取并流向 Grafana 的指标\
虚线：配置、环境变量注入与抓取目标选择\
编号 ①–⑦ 按顺序跟随一次请求及指标：用户经前端与 Service `api` 访问后端并读写数据库，后端指标进入 Prometheus 后由 Grafana 展示

<div style="break-before: page"></div>

<img src="report-assets/diagrams/lab3-observability.png" alt="Lab 3 观测数据流" style="width: 90%; max-height: none">

图 2 Lab 3 观测数据流\
灰色实线：应用请求与数据库读写；青色粗线：Prometheus 主动拉取并供 Grafana 查询的指标流\
虚线：ServiceMonitor 匹配 Service `api` 的 `metrics` 端口、PrometheusRule 提供告警规则、Grafana sidecar 自动加载 Dashboard ConfigMap

<div style="break-before: page"></div>

## 1. 实验环境介绍

| 项目            | 内容                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------ |
| 主机            | Windows 11 Pro，Docker Desktop（WSL 2 后端），24 个 CPU、31 GB 内存，WSL 内存上限 20 GB           |
| Kubernetes 环境 | minikube v1.39.0，docker 驱动，`--cpus=6 --memory=10240`                        |
| Kubernetes 版本 | 服务端 v1.37.0；kubectl v1.37.1                                           |
| 节点数量        | 1（节点 `minikube`，同时承担控制面和工作负载）                                                   |
| Helm            | v4.3.3                                                                                           |
| 观测组件        | kube-prometheus-stack 93.4.0（Prometheus Operator v0.95.2），Prometheus v3.16.0，Grafana 13.3.1 |
| 负载工具        | k6（镜像 `grafana/k6:2.4.0`），在集群内以 Job 运行                                                |
| 应用镜像        | `venue-booking/api:3.0.1`、`venue-booking/frontend:3.0.1` |

主机资源充裕，本组将单节点 minikube 的配额从建议的 4 CPU / 8192 MB 提高到 6 CPU / 10240 MB。节点容量字段读取到的是底层 WSL 虚拟机的 24 CPU 与约 20 GiB 内存，minikube 容器本身受上述配额限制。

观测组件通过 Helm release `kps` 部署在 `monitoring` 命名空间，当前为修订号 3：首次安装因网络中断导致镜像拉取超时失败，预载镜像后第 2 次安装成功，实验前更新配置完成第 3 次部署。`monitoring` 中运行的 5 个 Pod 包括 Grafana、Prometheus Operator、kube-state-metrics、node-exporter 与 Prometheus 实例，全部为 `Running` 且重启次数为 0。Alertmanager 已关闭，不启动对应 Pod；node-exporter 占用主机网络 9100 端口，与 Lab 2 的 Fluent Bit DaemonSet 互不冲突。

## 2. 可观测性架构

系统整体部署与观测数据流见图 1 和图 2。集群内共有四类指标源：3 个 API 副本在 9464 端口暴露 HTTP 耗时直方图、业务计数器与进程指标；kubelet 内置的 cAdvisor 提供容器 CPU 和内存用量；kube-state-metrics 将 Deployment、StatefulSet、DaemonSet、Pod、Job 与 CronJob 的对象状态转为指标；node-exporter 提供节点指标，本组 Dashboard 未直接引用。Prometheus 每 15 秒主动拉取一次并评估告警规则，Grafana 通过 Prometheus 数据源执行 PromQL 查询。

部署采用 `helm upgrade --install` 从 OCI 仓库 `oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack` 安装 chart。ServiceMonitor `api` 与 PrometheusRule `venue-booking`、Dashboard ConfigMap 分两次通过 `kubectl apply -k` 独立应用，避免在未安装 Operator CRD 的集群上部署 Lab 2 应用清单时报错。集群按职责划分为三个命名空间：`monitoring` 存放观测组件与自定义资源，`venue-booking` 运行业务应用，`venue-load` 隔离 k6 负载 Job。Prometheus 与 Grafana 均不对集群外开放，通过本地端口转发 `kubectl -n monitoring port-forward` 分别映射 `svc/kps-kube-prometheus-stack-prometheus` 的 9090 端口和 `svc/kps-grafana` 的 80 端口访问。

为适配本地单节点环境，Helm values 做了以下裁剪与调整，部署后 Prometheus 中 12 个启用的抓取池全部为 `UP`：

| 配置项 | 取值 | 原因 |
| ------ | ---- | ---- |
| `alertmanager.enabled` | `false` | 仅在 Prometheus 查看告警状态，不发送外部通知，节省资源 |
| `kubeControllerManager`、`kubeScheduler`、`kubeEtcd`、`kubeProxy` | `enabled: false` | minikube 无独立可抓取的控制面端点，开启后目标常驻 `DOWN` |
| 对应 6 组 `defaultRules.rules` | `false` | 消除上述控制面关闭后的默认规则误报 |
| `defaultRules.disabled.PrometheusNotConnectedToAlertmanagers` | `true` | 关闭 Alertmanager 后该默认告警会持续触发 |
| `prometheusSpec.scrapeInterval`、`evaluationInterval` | `15s` | 与 ServiceMonitor 一致，确保 3 分钟故障有足够采样点 |
| `prometheusSpec.retention`、`retentionSize` | `24h`、`2GB` | 仅保留当日实验数据，限制本地磁盘占用 |
| `prometheusSpec.resources` | 请求 250m / 512Mi，内存上限 2Gi | 仅约束 Prometheus 资源，其余组件沿用 chart 默认值 |
| `*SelectorNilUsesHelmValues`、Grafana sidecar | 保持默认 | 仅纳管带 `release: kps` 标签的 CR，自动导入带 `grafana_dashboard: "1"` 的 Dashboard |

## 3. 指标接入与采集

### 3.1 指标库、端点与接入改动

业务 API 基于 Hono 与 oRPC 构建。本组未选用需手写计时中间件的 `prom-client`，而是采用 OpenTelemetry 组合：`@hono/otel` 按语义约定记录 HTTP 请求耗时直方图，`@opentelemetry/sdk-metrics` 配置直方图分桶与属性白名单，`@opentelemetry/exporter-prometheus` 在独立端口 9464 上提供 Prometheus 文本格式的 `/metrics`，`@opentelemetry/host-metrics` 仅采集进程 CPU 与内存。将指标端口与业务端口分离后，即使 `/api/health` 失败，Prometheus 仍能继续抓取，且 nginx 不转发该端口。

为控制标签基数并提高延迟精度，接入时做了四项处理。第一，HTTP 指标中间件注册在 `/api/health` 之后，每 5 秒一次的就绪探针不计入请求统计。第二，oRPC 挂载在统一通配路径下，Hono 默认只能看到 `/api/*`，因此通过 oRPC 拦截器把过程定义中的路由模板传给指标中间件，保留 `{id}` 形式且不含 `/api` 前缀，未匹配请求统一记为 `/unmatched`；同时启用属性白名单，仅保留路由、方法、状态码、5xx 错误类型与服务名，杜绝预约人姓名或编号进入标签。第三，exporter 仅为计数器加 `_total` 后缀而不给直方图加单位后缀，实际指标族名为 `http_server_request_duration_*`；由于默认桶边界从 5 ms 起，短耗时请求的 P95 会卡在固定插值上，本组显式配置了 0.001、0.0025、0.005、0.01、0.025、0.05、0.1、0.25、0.5、1、2.5、5 秒的桶边界。第四，业务路由器维护创建、冲突与取消三个计数器，分别在事务提交后、排他约束返回 409 前以及状态实际由确认转为取消时加 1，并在进程启动时预置为 0，确保空闲时序列即存在。

为完成上述接入，主要改动了以下文件：

- `apps/api/src/lib/metrics.ts`：创建 9464 端口 exporter、指标提供者、进程指标及业务计数器工厂。
- `apps/api/src/server.ts`：数据库迁移完成后启动指标服务，收到 SIGTERM 时随数据库连接一并关闭。
- `apps/api/src/app.ts`：在 `/api/health` 后挂载 HTTP 指标中间件，并通过 oRPC 拦截器注入路由模板。
- `apps/api/src/routers/reservations.ts`：在预约创建、409 冲突与取消逻辑处累加业务计数器。
- `deploy/k8s/api.yaml`：在 API 容器与 Service 中新增名为 `metrics` 的 9464 端口。
- `deploy/k8s/monitoring/api-servicemonitor.yaml`：声明 ServiceMonitor `api`。

### 3.2 主要指标清单

Prometheus 抓取 API 指标时会自动附加 `namespace`、`service`、`pod`、`instance`、`job`、`container`、`endpoint` 等目标标签，下表不再重复列出。

| 指标名称 | 来源组件 | 类型 | 主要标签 | 含义 |
| -------- | -------- | ---- | -------- | ---- |
| `http_server_request_duration_bucket`、`http_server_request_duration_count`、`http_server_request_duration_sum` | API `@hono/otel` | Histogram | `http_route`、`http_request_method`、`http_response_status_code`、`le` | 请求耗时分桶计数、请求总数与耗时总和，用于速率、错误比例与 P95 |
| `venue_reservations_created_total`、`venue_reservations_conflicts_total`、`venue_reservations_cancelled_total` | API 业务计数器 | Counter | 仅目标标签 | 成功创建、409 冲突与实际取消的预约累计次数 |
| `up` | Prometheus | Gauge | `namespace`、`service`、`pod` | 最近一次抓取是否成功，1 表示成功，0 表示失败 |
| `container_cpu_usage_seconds_total` | kubelet / cAdvisor | Counter | `namespace`、`pod`、`container`、`image` | 容器累计使用的 CPU 秒数 |
| `container_memory_working_set_bytes` | kubelet / cAdvisor | Gauge | `namespace`、`pod`、`container`、`image` | 容器当前工作集内存 |
| `kube_deployment_spec_replicas`、`kube_deployment_status_replicas_available`、`kube_deployment_status_replicas_ready` | kube-state-metrics | Gauge | `namespace`、`deployment` | Deployment 期望、可用与就绪副本数 |
| `kube_statefulset_replicas`、`kube_statefulset_status_replicas_available`、`kube_statefulset_status_replicas_ready` | kube-state-metrics | Gauge | `namespace`、`statefulset` | StatefulSet 期望、可用与就绪副本数 |
| `kube_daemonset_status_desired_number_scheduled`、`kube_daemonset_status_number_ready` | kube-state-metrics | Gauge | `namespace`、`daemonset` | DaemonSet 期望与就绪 Pod 数 |
| `kube_pod_container_status_restarts_total` | kube-state-metrics | Counter | `namespace`、`pod`、`container` | 容器累计重启次数 |
| `kube_job_status_active`、`kube_job_status_start_time`、`kube_job_status_completion_time` | kube-state-metrics | Gauge | `namespace`、`job_name` | Job 运行中 Pod 数及开始、完成时间戳 |
| `kube_job_complete`、`kube_job_failed` | kube-state-metrics | Gauge | `namespace`、`job_name`、`condition` | Job 的 Complete 与 Failed 状态条件 |
| `kube_cronjob_status_last_schedule_time`、`kube_cronjob_status_last_successful_time`、`kube_cronjob_next_schedule_time` | kube-state-metrics | Gauge | `namespace`、`cronjob` | CronJob 上次调度、上次成功与下次调度时刻 |
| `kube_node_info` | kube-state-metrics | Gauge | `node` | 节点元信息，用于统计集群节点数 |
| `ALERTS` | Prometheus | Gauge | `alertname`、`alertstate` | 处于 pending 或 firing 状态的告警 |

### 3.3 抓取配置与 Targets 状态

![Prometheus Targets 页面](report-assets/lab3-01-prometheus-targets.png)

图 3 Prometheus Targets 页面\
抓取池 `serviceMonitor/monitoring/api/0` 显示 3 / 3 up\
截于全部实验结束后的 18:34，页面仅展示相对时间，包含实验 C1 重建的 Pod `api-754f995cc7-h7rts`

ServiceMonitor `api` 位于 `monitoring` 命名空间，携带 `release: kps` 标签，跨命名空间匹配 `venue-booking` 中带 `app.kubernetes.io/name: api` 标签的 Service，每 15 秒抓取一次 `metrics` 端口的 `/metrics`，超时 5 秒。如图 3 所示，API 抓取池 3 个目标全部为 `UP`，与 Deployment `api` 的 3 个副本一一对应，单次抓取耗时约 3 ms。实验前滚动更新曾遗留一条值为 0 的旧 Pod 序列 `api-649f85c754-dmbs2`，按 `up == 1` 计数不受影响。Operator 生成的抓取配置只丢弃 `Failed` 和 `Succeeded` 阶段的 Pod，不按就绪状态过滤，因此实验 C2 中 API 全部未就绪时仍保持 3 个目标 `UP`。

选用 ServiceMonitor 而非 PodMonitor 有三点原因：Lab 2 已存在 Service `api`，增加命名端口即可直接复用其标签选择器；单个对象自动跟随端点列表发现全部副本，扩缩容或重建无需改动配置；打上 `release: kps` 标签即可匹配 chart 默认选择器。

## 4. Grafana Dashboard 说明

`Venue Booking` Dashboard 通过 Grafana Foundation SDK 生成 JSON 并打包为 ConfigMap `venue-booking-dashboard`，由 Grafana sidecar 自动导入更新。全表共 6 行 12 个时间序列面板，数据源为 Prometheus，最小间隔与默认刷新周期均为 15 秒；同 Pod 在各面板保持配色一致，状态码按 2xx 绿、409 琥珀、其他 4xx 橙、5xx 红区分，期望副本数用虚线标出。

<div style="break-before: page"></div>

<img src="report-assets/lab3-02-dashboard-overview.png" alt="Dashboard 整体" style="width: 60%; max-height: none">

图 4 `Venue Booking` Dashboard 整体\
时间范围：2026-12-17 17:03:00 至 17:15:00，覆盖实验 A 与实验 B 前半段\
图例中值为 0 的 `api-649f85c754-*` 与 `web-7c47968fcf-jbf7v` 为实验前滚动更新替换掉的旧 Pod

### 4.1 面板查询与实测结果

| 面板名称 | PromQL | 含义 | 本组观察到的结果 |
| -------- | ------ | ---- | ---------------- |
| Request rate by pod | `sum by(pod)(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval]))` | 各 API Pod 每秒请求数 | 实验 A 平台期 3 个 Pod 均值约 9.6、10.0、9.9 req/s，分布均匀 |
| Responses by status | 2xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"2.."}[$__rate_interval])) or vector(0))`<br>409：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code="409"}[$__rate_interval])) or vector(0))`<br>Other 4xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"4..",http_response_status_code!="409"}[$__rate_interval])) or vector(0))`<br>5xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"5.."}[$__rate_interval])) or vector(0))` | 按状态码类别统计的请求速率，409 单独列出 | 实验 A 平台期 2xx 约 26.5 req/s，409 约 2.9 req/s，其余 4xx 与 5xx 为 0 |
| Error ratio | 409：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code="409"}[$__rate_interval])) or vector(0)) / (sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval])) > 1)`<br>Other 4xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"4..",http_response_status_code!="409"}[$__rate_interval])) or vector(0)) / (sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval])) > 1)`<br>5xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"5.."}[$__rate_interval])) or vector(0)) / (sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval])) > 1)` | 各类错误占总请求的比率，虚线为 5xx 的 5% 阈值 | 实验 A 中 409 稳定在 10.0%，5xx 为 0；实验 C2 停机断流后呈空白 |
| P95 latency by route | `histogram_quantile(0.95, sum by(le,http_request_method,http_route)(rate(http_server_request_duration_bucket{namespace="venue-booking",service="api"}[$__rate_interval])))` | 按方法与路由模板计算的 P95 耗时 | `GET /venues` 约 2.4 ms，`POST /reservations` 约 15.5 ms，`POST /reservations/{id}/cancel` 约 9.5 ms |
| Booking activity | Created：`sum(rate(venue_reservations_created_total{namespace="venue-booking",service="api"}[$__rate_interval]))`<br>Conflicts (409)：`sum(rate(venue_reservations_conflicts_total{namespace="venue-booking",service="api"}[$__rate_interval]))`<br>Cancelled：`sum(rate(venue_reservations_cancelled_total{namespace="venue-booking",service="api"}[$__rate_interval]))` | 每秒预约创建、冲突与取消速率 | 创建与取消重合在约 8.8 次/秒，冲突约 2.9 次/秒 |
| Pod CPU (cores) | `sum by(pod)(rate(container_cpu_usage_seconds_total{namespace="venue-booking",container!="",image!=""}[$__rate_interval]))` | `venue-booking` 各 Pod 的 CPU 核数 | API 从 0.002–0.003 升至 0.020–0.026 核，`postgres-0` 从 0.008 升至 0.046 核，`web` 无变化 |
| Pod memory | `sum by(pod)(container_memory_working_set_bytes{namespace="venue-booking",container!="",image!=""})` | 各 Pod 工作集内存 | API 从 35.5–37.0 MiB 升至 52.5–53.8 MiB，`postgres-0` 从 56.6 升至 74.0 MiB |
| Replicas desired vs available | `kube_deployment_status_replicas_available{namespace="venue-booking"}`<br>`kube_statefulset_status_replicas_available{namespace="venue-booking"}`<br>`kube_deployment_spec_replicas{namespace="venue-booking"}`<br>`kube_statefulset_replicas{namespace="venue-booking"}` | Deployment 与 StatefulSet 期望及可用副本数 | 正常期 `api` 3/3、`web` 2/2、`postgres` 1/1；C2 中 `postgres` 与 `api` 依次跌至 0 |
| DaemonSet desired vs ready | `kube_daemonset_status_number_ready{namespace="venue-booking"}`<br>`kube_daemonset_status_desired_number_scheduled{namespace="venue-booking"}` | DaemonSet 期望与就绪 Pod 数 | `fluent-bit` 恒为 1/1，与单节点数一致 |
| Pod restarts (current pods) | `sum by(pod)(kube_pod_container_status_restarts_total{namespace="venue-booking",pod!~"venue-report-.*"})` | 当前存续 Pod 的累计重启次数，不含报告 Job | 全部实验期间均为 0，包含 C2 中 API 失活的 3 分钟 |
| Report Jobs | Active：`sum(kube_job_status_active{namespace="venue-booking",job_name=~"venue-report-.*"}) or vector(0)`<br>Succeeded (last 5 min)：`count(kube_job_status_completion_time{namespace="venue-booking",job_name=~"venue-report-.*"} > time() - 300) or vector(0)`<br>Failed (last 5 min)：`count((kube_job_status_start_time{namespace="venue-booking",job_name=~"venue-report-.*"} > time() - 300) and on(job_name) (kube_job_failed{namespace="venue-booking",job_name=~"venue-report-.*",condition="true"} == 1)) or vector(0)` | 运行中及近 5 分钟成功、失败的报告 Job 数 | 成功数在 2 与 3 间交替，17:14 手动触发后升至 4，正常期失败为 0 |
| CronJob age (every 2 min) | Since last schedule：`time() - kube_cronjob_status_last_schedule_time{namespace="venue-booking",cronjob="venue-report"}`<br>Since last success：`time() - kube_cronjob_status_last_successful_time{namespace="venue-booking",cronjob="venue-report"}` | 距上次调度与上次成功的秒数，虚线为 120 秒 | 双锯齿线在 120 秒内周期回落，成功滞后调度约 3 秒，谷底约 10–15 秒 |

### 4.2 计算口径、时间窗口与资源映射

请求速率对 `_count` 计数器取 `rate()` 后按 Pod 或状态码聚合。错误比例用某类状态码速率除以总请求速率：分子附加 `or vector(0)` 防止零错误时断线，分母附加 `> 1` 防止空闲期偶发一两个请求画出虚高比例或产生 0/0。响应时间对 `_bucket` 取 `rate()` 并按 `le`、方法与路由汇总后，通过 `histogram_quantile(0.95, …)` 在所在桶内线性插值估算 P95。资源查询用 `container!=""` 和 `image!=""` 过滤掉 cAdvisor 的 Pod 级汇总与 pause 容器。

时间窗口按场景分三档选取。Grafana 面板统一使用 `[$__rate_interval]`，按 15 秒抓取间隔自动保持至少 4 个采样点即 1 分钟，在时间跨度拉长时随查询步长自动扩大，避免漏采样。告警规则与瞬时诊断查询固定使用 `[1m]`，既满足 `rate()` 至少两个样本的下限，又能在 3 分钟故障内迅速暴露变化，而 `[5m]` 会把短时中断摊平。实验 A 统计整段平台期均值时采用 `[7m]`，与 7 分钟平台期时长对齐。

资源与工作负载面板与 Lab 2 架构一一对应：Pod CPU 与内存覆盖 `venue-booking` 全部业务 Pod，其中 `api` 内存上限设为 256Mi，负载下工作集仅用到约五分之一，k6 放在 `venue-load` 命名空间以免污染统计；副本面板对应 `api` 3 副本、`web` 2 副本和 `postgres` 1 副本，DaemonSet 面板对应单节点 `fluent-bit`；重启面板排除短生命周期报告 Job，因 Lab 2 将 API 存活探针设为 `tcpSocket`，数据库断连不会触发 API 重启；Job 与 CronJob 面板以 `venue-report-.*` 统一覆盖手动与每 2 分钟一次的定时任务，120 秒虚线对应演示周期。

### 4.3 告警规则

PrometheusRule `venue-booking` 每 15 秒评估一次，全部 5 条规则均通过 `promtool` 单元测试覆盖触发与非触发场景：

| 告警名称 | 触发条件 | for | 级别 |
| -------- | -------- | --- | ---- |
| `ApiUnderReplicated` | `api` 可用副本数小于期望副本数 | 15s | warning |
| `ApiUnavailable` | `api` 就绪副本数等于 0 | 30s | critical |
| `PostgresUnavailable` | `postgres` 就绪副本数等于 0 | 30s | critical |
| `ApiHigh5xx` | 1 分钟内 5xx 占比高于 5% 且总请求速率大于 1 req/s | 15s | warning |
| `ReportJobFailed` | 15 分钟内启动的报告 Job 处于 Failed 状态 | 15s | warning |

按 Lab 2 配置，失败的 Job 最多保留 1 小时，因此 `ReportJobFailed` 加上 15 分钟启动窗口限制，防止单次历史失败让告警持续 1 小时。

## 5. 观测实验与结果分析

以下时间均为 2026 年 12 月 17 日东八区时间。实验 A、C1 与 C2 复用同一套 k6 负载模型：在 `venue-load` 命名空间以 Job 运行，30 秒升至 9 个虚拟用户，保持 7 分钟平台期，再用 30 秒降至 0。脚本直接向 `http://api.venue-booking:3000/api` 发请求，超时 5 秒，每个请求新建 TCP 连接以便 kube-proxy 在副本间分发。每次迭代依次查询场地、创建预约、每 3 次迭代重复提交同一预约以制造预期 409、取消预约并休眠 1 秒；若创建失败则休眠 1 秒后直接进入下次迭代。

### 5.1 实验 A：正常业务负载

实验旨在检验正常业务压力下的请求速率、副本负载均衡、状态码分布、接口延迟与资源变化。执行 `kubectl apply -k scripts` 启动负载，运行时间为 17:04:58 至 17:13:01，平台期为 17:05:27 至 17:12:27，空闲基线取 17:04:56，平台期中点取 17:08:57。

![实验 A 的请求与延迟](report-assets/lab3-03-a-traffic.png)

图 5 实验 A 的 Traffic 与 Errors & latency 面板\
时间范围：17:04:00 至 17:14:00

![实验 A 各 Pod 的请求速率查询](report-assets/lab3-13-a-explore-rate.png)

图 6 Grafana Explore 查询实验 A 各 Pod 请求速率\
时间范围：17:04:00 至 17:14:00\
查询：`sum by(pod)(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[1m]))`

k6 共完成 13297 个请求且零失败，包括 3989 次场地查询、3988 次预约创建、3988 次取消以及 1332 次预期 409 冲突。受 1 分钟速率窗口影响，图 5 中的总速率约在 17:06 才站稳 29.4 req/s，负载结束后归零。图 6 中 3 条 Pod 曲线在单分钟窗口内略有交错，中点读数为 8.8、10.6、9.9 req/s，而整段 7 分钟平台期均值相差不到 4%，3 个 Pod 分别创建了 1305、1379、1304 条预约，说明新建连接策略实现了均衡分担。

状态码与业务指标完全吻合：HTTP 409 总数与 `venue_reservations_conflicts_total` 均为 1332，三个业务计数器终值与 k6 统计一字不差。如果改用 `increase(venue_reservations_created_total[10m])` 估算创建总数，由于首末样本增量会被外推到整个 10 分钟窗口，结果为 4045，偏高约 1.4%，需要精确总数时应直接读取累计计数器。

延迟与资源表现符合预期。服务端平台期整体 P95 为 9.8 ms，与客户端 k6 测得的 10.22 ms 接近，中点平均耗时 4.8 ms。拆到接口维度，创建预约因需事务锁行与写库最慢；在平台期中点按状态码细分，`POST /reservations` 的 409 响应 P95 约 9.7 ms，明显快于成功的 201 的 19.0 ms，可能因为冲突在数据库排他约束处即被拒绝，未完成写入。资源方面，3 个 API Pod 合计 CPU 仅约 0.07 核，远未触及集群上限；`postgres-0` 承担全部事务，增幅最大；`fluent-bit` 因采集每个请求的日志，CPU 从 0.0006 升至 0.0087 核；负载不经过前端，`web` 资源曲线保持平直。

### 5.2 实验 B：Kubernetes 工作负载

实验在 17:13:59 至 17:18:00 开展，目的是把 kube-state-metrics 指标与 `kubectl` 现场状态逐项核对，并验证手动与定时报告 Job 的观测表现。操作依次为对照工作负载与节点数、17:14:08 手动触发一次报告 Job、等待 17:16:00 的 CronJob 调度：

```bash
kubectl -n venue-booking get deploy,sts,ds,job,cronjob -o wide
kubectl -n venue-booking exec deploy/web -- wget -qS -O- --header 'Content-Type: application/json' \
  --post-data '{"from":"2026-12-10","to":"2026-12-17"}' http://web:8080/api/reports
```

![实验 B 中 Deployment 的期望副本数与可用副本数](report-assets/lab3-14-b-explore-replicas.png)

图 7 Grafana Explore 查询实验 B 中 Deployment 期望与可用副本数\
时间范围：17:13:00 至 17:18:00\
查询 A：`kube_deployment_spec_replicas{namespace="venue-booking"}`；查询 B：`kube_deployment_status_replicas_available{namespace="venue-booking"}`

17:13:59 的核对表明，Deployment、StatefulSet、DaemonSet 的期望与就绪副本数以及 `count(kube_node_info)` 读到的节点数 1 均与 `kubectl` 完全一致，图 7 中 `api` 与 `web` 的期望和可用曲线完全重合。

17:14:08 触发的手动 Job `venue-report-manual-51-9471e` 于 17:14:11 完成，耗时 3 秒，Prometheus 中记录的起止 Unix 时间戳 1797498848 与 1797498851 精确对应这两个时刻，`kube_job_complete` 为 1 且 `kube_job_failed` 为空。17:16:00 CronJob `venue-report` 按期创建 `venue-report-29958316`，17:16:03 完成，下一次调度时间戳 1797499080 对应 17:18:00，符合每 2 分钟周期。因为 3 秒执行时长短于 15 秒抓取间隔，Report Jobs 面板不会画出持续的 Active 曲线，而是通过近 5 分钟成功数跃升和 CronJob age 的锯齿波反映任务正常完成，结果与预期一致。

### 5.3 实验 C1：负载中删除一个 API Pod

实验在 17:18:37 至 17:26:41 的 k6 负载期间删除一个 API Pod，验证多副本自愈速度、抓取目标跟随与客户端错误情况。注入命令为：

```bash
kubectl -n venue-booking delete pod api-754f995cc7-dw74f --wait=false
```

| 阶段 | 时间 | 现象与依据 |
| ---- | ---- | ---------- |
| 负载基线 | 17:20:23–17:21:08 | 可用副本 3、抓取目标 3，总速率约 29 req/s，各 Pod 9.1–10.5 req/s，P95 9.7–9.9 ms，无告警 |
| 故障注入 | 17:21:15 | 删除 `api-754f995cc7-dw74f`，ReplicaSet 立即创建替代 Pod `api-754f995cc7-h7rts` |
| 自动恢复 | 17:21:18 | 删除后 3 秒，无需人工干预，新 Pod 变为 `1/1 Running` |
| 指标异常 | 17:21:23 | 轮询查到 `count(up==1)` 短暂为 4，旧目标尚未移除而新目标已被抓取 |
| 流量交接 | 17:21:38–17:21:53 | 目标数回落至 3，`dw74f` 消失，`h7rts` 从 3.2 req/s 爬升，17:21:53 总速率短暂跌至 25.9 req/s |
| 指标正常 | 17:22:38 | 3 个 Pod 速率恢复至 9.6–10.2 req/s，总速率 29.6 req/s |
| 负载结束 | 17:26:41 | k6 共发 13268 个请求，0 失败，客户端 P95 11.01 ms、最大 660.5 ms |

![实验 C1 的抓取目标数与可用副本数](report-assets/lab3-15-c1-explore-targets.png)

图 8 Grafana Explore 查询实验 C1 抓取目标数与可用副本数\
时间范围：17:20:30 至 17:24:30\
查询 A：`count(up{namespace="venue-booking",service="api"}==1)`；查询 B：`kube_deployment_status_replicas_available{namespace="venue-booking",deployment="api"}`

本次实验最反直觉的现象在于图 8 看起来风平浪静：两条曲线在每个 15 秒采样点上都稳稳停在 3，`for: 15s` 的 `ApiUnderReplicated` 也没有触发。原因是节点本地已有镜像，新 Pod 仅用 3 秒就绪，短于 kube-state-metrics 的 15 秒抓取间隔；17:21:23 轮询捕获到的 4 个目标也恰好落在 17:21:15 与 17:21:30 两个步长点之间。这验证了基于轮询的监控边界：当自愈速度快于抓取周期，副本数指标无法留下缺口记录。

客户端零失败且服务端没有 5xx 序列，原因在于 API 收到 SIGTERM 后会停止接收新连接并排空在途请求。由于未配置 preStop 延迟且端点摘除与信号发送异步，删除瞬间新建连接理论上仍可能被拒，本次未触发。17:21:53 总速率短暂回落至 25.9 req/s 以及 `h7rts` 约 1 分钟的爬升斜坡，均为旧序列停止计数与新序列从零累加叠加 `[1m]` 窗口所致。实验在 17:22:53 至 17:24:23 出现一次脱离故障窗口的延迟波动，全局 P95 升至 13.7–20.6 ms 后于 17:24:38 回落至 9.7 ms，本组未能查明诱因。

### 5.4 实验 C2：负载中数据库不可用

实验在 17:31:46 至 17:39:48 的 k6 负载期间将 PostgreSQL 缩容至 0 约 3 分钟再恢复，观察依赖不可用时的指标、错误率与告警表现。关键操作命令：

```bash
kubectl -n venue-booking scale sts/postgres --replicas=0   # 17:34:25 故障注入
kubectl -n venue-booking scale sts/postgres --replicas=1   # 17:37:31 恢复操作
kubectl -n venue-booking delete job venue-report-29958336  # 17:38:54 删除失败报告 Job
```

| 阶段 | 时间 | 现象与依据 |
| ---- | ---- | ---------- |
| 负载基线 | 17:33:02–17:34:17 | `api` 就绪 3、`postgres` 1，速率约 29 req/s，P95 9.6–12.4 ms，3 目标 `UP`，无告警 |
| 故障注入 | 17:34:25 | `postgres` 缩容到 0，`postgres-0` 立即终止 |
| 指标首现异常 | 17:34:30 | `postgres` 就绪副本降为 0，k6 首次出现 5 秒请求超时 |
| API 全部失活 | 17:34:38–17:34:45 | 3 个 API Pod 探针失败变为未就绪，17:34:40 k6 首次连接被拒，17:34:45 API 可用副本为 0 |
| 错误与告警触发 | 17:35:00–17:35:30 | 17:35:00 原始 500 计数定格在 27；17:35:15 两条停机告警 firing；17:35:30 `ApiUnavailable` firing、速率归零 |
| 定时任务失败 | 17:36:00–17:37:45 | CronJob 创建的 `venue-report-29958336` 因 DNS 失败结束为 Failed，17:37:45 `ReportJobFailed` firing |
| 恢复操作 | 17:37:31 | `postgres` 扩容至 1，17:37:34 数据库就绪，17:37:35–17:37:41 三个 API Pod 依次就绪 |
| 指标与告警恢复 | 17:37:45–17:38:30 | 17:37:45 副本数回到 3；17:38:00 三条停机告警消失、速率回升至 11.0 req/s；17:38:30 恢复 30.4 req/s |
| 清理与结束 | 17:38:54–17:39:48 | 17:38:54 删除失败 Job 后 17:39:15 告警消失；17:39:48 k6 因未达阈值结束为 Failed |

![实验 C2 的请求与工作负载](report-assets/lab3-07-c2-dashboard.png)

图 9 实验 C2 的 Traffic 与 Workloads 面板\
时间范围：17:31:00 至 17:43:00

![实验 C2 中处于 firing 状态的告警](report-assets/lab3-08-c2-alerts-graph.png)

图 10 实验 C2 中处于 firing 状态的告警\
时间范围：17:31:00 至 17:43:00，Prometheus 堆叠图表\
查询：`sum by (alertname) (ALERTS{alertstate="firing",alertname=~"Api.*|Postgres.*|ReportJob.*"})`

本次实验最关键的偏差在于：持续约 189 秒的数据库断连造成了大规模客户端失败，但 Dashboard 上的 5xx 曲线始终贴近 0，`ApiHigh5xx` 也从未进入 pending。客户端 k6 在 8159 个请求中录得 460 次失败，占比 5.63%，其中 279 次超时、175 次连接被拒、6 次为其他非预期失败；服务端原始 5xx 计数器却只在 17:35:00 记录到 27 个 500 响应，包含 `/venues` 18 个与 `/reservations` 9 个，且此后不再增长。

造成这种落差有两个叠加原因。第一，3 个 API Pod 在停机后 13–14 秒便因 `/api/health` 执行 `select 1` 超时或返回 503 而失去就绪状态，Service `api` 端点被清空，17:34:40 起 kube-proxy 直接拒绝连接，大量失败请求根本没有到达 API 进程。第二，那两条 500 序列在实验前从未存在，首次被 Prometheus 抓取时值就已分别是 18 和 9，而 `rate()` 只能计算相邻样本之间的增量，首个样本无法计入速率，导致有流量期间 5xx 速率和比例均为 0；17:35:30 之后再无请求完成，Error ratio 面板因分母 `> 1` 条件变为一片空白。由于客户端和服务端均未保留逐请求状态码日志，460 次客户端失败与 27 个服务端 500 无法逐一对应。

其余表现符合预期。如图 9 所示，工作负载面板清楚记录了 `postgres` 在 17:34:30 先掉到 0、`api` 在 17:34:45 随后掉到 0，同时请求速率逐点从 21.5、12.1、1.8 跌到 0 req/s；全过程 API Pod 重启次数为 0，印证了 `tcpSocket` 存活探针防止依赖故障引发重启风暴的作用。3 个 API 抓取目标在整个停机期间始终为 `UP`，保住了故障窗口的数据连续性。告警侧如图 10 所示：`PostgresUnavailable` 与 `ApiUnderReplicated` 在 17:35:15 采样点已处于 firing，`ApiUnavailable` 于 17:35:30 跟进，恢复操作 29 秒后的 17:38:00 采样点三者全部消除；停机期间 17:36:00 调度的 `venue-report-29958336` 因 Headless Service 无端点报 `getaddrinfo EAI_AGAIN postgres` 失败，致使 17:37:45 出现 4 条告警同时 firing，人工删除该 Job 后告警提前消除。chart 自带的 `KubePodNotReady`、`KubeDeploymentReplicasMismatch` 和 `KubeJobFailed` 因 `for` 时长更长，仅停留在 pending。实验结束后 17:43:46 复核确认所有 Pod 正常零重启、通过前端读写预约成功、3 个抓取目标 `UP` 且无本组告警残留。

## 6. 总结与反思

### 6.1 Dashboard 的能力边界

这套 Dashboard 能可靠回答五类问题：请求总量与在各 API 副本上的分担是否均匀；状态码分布及预期 409 冲突比例是否稳定；各路由的 P95 延迟与读写接口差异；预约创建、冲突与取消的业务速率及精确总量；各工作负载副本是否偏离期望、故障发生时哪个组件先失去就绪状态，以及报告任务是否按期成功。

它回答不了五类问题：客户端真实遭遇的失败，尤其是被 kube-proxy 拒绝或超时而未到达服务端的请求；错误背后的具体异常原因；新出现错误序列在首个抓取样本前的突发增量；数据库内部连接数、锁等待与慢查询，因为集群未部署 PostgreSQL exporter；单个请求耗时在应用代码、数据库与网络之间的拆分。

### 6.2 日志与追踪的补充价值

日志能够补齐错误原因与请求明细。API 已对健康检查以外的每个请求输出方法、路径、状态码、总耗时与处理副本，遇到非预期错误时会打印完整异常，但 Lab 2 的 Fluent Bit 目前仅把日志写到自身标准输出，没有接入可查询后端。如果接入 Loki 并在 Grafana 按时间联动，就能从 17:35 的 27 个 500 直接定位到对应异常栈和 Pod，也能直接看到报告 Job 的 `EAI_AGAIN` 报错。

追踪能够补齐单次请求的内部耗时拆分。本实验在指标中间件中关闭了链路追踪；开启后可以把一次请求拆成 HTTP 处理、连接获取与 SQL 执行等跨度，从而查明创建预约慢于查询场地的具体环节，也能定位实验 C1 中 17:22:53 至 17:24:23 那段未明 P95 波动的来源。

### 6.3 最有用的面板

本组认为最有用的是 `Replicas desired vs available`。它不依赖业务流量：实验 C2 中请求速率归零、Error ratio 留白、5xx 告警沉默时，该面板仍直接画出 `postgres` 先于 `api` 掉到 0 并在恢复后同步回到期望虚线，一眼指明故障传导顺序与根源。实验 C1 也提醒了它的边界：当 Pod 替换在 3 秒内完成、短于 15 秒抓取间隔时，面板不会留下任何波动痕迹。

## 7. 小组分工与问题解决

### 7.1 小组成员与分工

下表列出 `508fc68` 之后的 Lab 3 分工及代表性提交。全部提交由同一账号推送，完整提交历史保存在代码仓库中。本组使用生成式 AI 辅助分析、编码与起草报告，所有配置、查询、实验结论与文字均由成员审阅并在集群上实测验证。

| 成员 | 学号 | 负责内容 | 代表提交 |
| ---- | ---- | -------- | -------- |
| 彭知书 | 23300660010 | API OpenTelemetry 接入、9464 指标端口、oRPC 路由标签、属性白名单、业务计数器、延迟桶与集成测试 | `5e39092`、`a23b1c8`、`8174833` |
| 黄泓力 | 24340240003 | Grafana Dashboard 面板代码、配色与图例优化、面板查询校验脚本与截图 | `c8405ad`、`5b8313c`、`b0241ca` |
| 郑皓名 | 23340240063 | Helm values、ServiceMonitor、PrometheusRule 与测试、k6 负载 Job、实验执行与证据采集 | `40a1566`、`b039c75`、`da8c711`、`198abf2` |
| 共同 | | 依赖配置、架构图绘制、使用文档与实验报告 | `1a52af2`、`a5c5500`、`60bb3ea`、`e14302a` |

### 7.2 主要问题与解决过程

| 问题 | 原因 | 解决过程 |
| ---- | ---- | -------- |
| 首次 Helm 安装因 Grafana 未就绪超时失败 | 安装期间网络中断，minikube 节点内 DNS 失败导致镜像无法拉取 | 在主机上预先 `docker pull` Grafana 与 Prometheus 镜像，经 `minikube image load` 导入节点后重新安装成功 |
| 集群重建后首个定时任务 `venue-report-29958216` 失败 | 启动竞态，API 尚未完成数据库迁移，报告任务找不到数据表 | 后续调度恢复正常；安装告警规则前手动删除该失败 Job，避免 `ReportJobFailed` 立即触发 |
| `@hono/otel` 记录的所有路由都是 `/api/*` | oRPC 挂载在单一通配中间件下，Hono 无法区分具体接口 | 在 oRPC 拦截器中把过程路由模板写入上下文，供 HTTP 指标中间件读取 |
| 直方图缺 `_seconds` 后缀，且 P95 停在 4.75 ms 等固定值 | exporter 不附带单位后缀；默认桶从 5 ms 起，短耗时请求只能桶内线性插值 | 按实际 `/metrics` 输出修正 PromQL 指标名，并在直方图配置中改为从 1 ms 起的桶边界，升级镜像至 3.0.1 |
| Report Jobs 面板数值与实际运行脱节，失败告警持续偏长 | 原查询统计保留的 Job 对象数，而失败 Job 最长保留 1 小时 | 面板改为统计运行中及近 5 分钟成功/失败数，`ReportJobFailed` 增加 15 分钟启动窗口限制 |
| 故障期 k6 高频空转重试，且负载 Pod 混入应用资源面板 | 创建失败提前返回跳过 1 秒休眠；k6 最初部署在 `venue-booking` | 失败分支补齐 1 秒休眠，并将 k6 Job 迁移至独立命名空间 `venue-load` |
| 实验 C2 首次出现的 500 响应不进入 `rate()` | 新序列首个样本已是累计值，缺少前序样本可计算增量 | 预创建全路由状态码组合代价过高，未采用；排查时辅以原始计数器查询并在报告中说明局限，业务计数器则在启动时预置为 0 |
