# 实验三报告：场地预约系统可观测性实践

《CS30074 云原生软件技术》课程实验三

| 项目     | 内容                                                                |
| -------- | ------------------------------------------------------------------- |
| 小组成员 | 彭知书（23300660010）、黄泓力（24340240003）、郑皓名（23340240063） |
| 代码仓库 | <https://github.com/Lucas2029460802/CloudNative>                    |
| 报告日期 | 2026 年 12 月 17 日                                                 |

## 概览

本组在 Lab 2 的 minikube 单节点集群上，用 Helm 安装了 kube-prometheus-stack（包含 Prometheus、Grafana、kube-state-metrics 和 node-exporter）。Prometheus 负责采集场地预约 API 指标及 Kubernetes 工作负载状态，Grafana 上建有 `Venue Booking` Dashboard。

- API 用 OpenTelemetry 记录 HTTP 请求耗时直方图和三个业务计数器（预约创建、冲突、取消），在独立的 9464 端口提供 `/metrics`。
- ServiceMonitor `api` 让 Prometheus 把 3 个 API 副本识别为 3 个抓取目标，每 15 秒抓取一次。
- Dashboard 共 6 行 12 个面板，由 TypeScript 代码生成 JSON，通过 ConfigMap 交给 Grafana sidecar 自动导入。
- PrometheusRule `venue-booking` 定义了 5 条告警，用 promtool 单元测试验证。
- 观测实验包括：实验 A 用 k6 施加 8 分钟负载；实验 B 对照 kubectl 和 kube-state-metrics；实验 C1 在负载期间删除一个 API Pod，实验 C2 在负载期间把 PostgreSQL 缩容到 0 再恢复。

实验要求与本报告各节的对应：

| 实验要求 | 本组实现 | 章节 |
| -------- | -------- | ---- |
| 环境、版本、节点与资源 | minikube v1.39.0，Kubernetes v1.37.0，1 个节点，6 CPU / 10240 MB；chart 93.4.0 | 1 |
| 部署 Prometheus 和 Grafana | Helm release `kps`，命名空间 `monitoring`，values 文件在 `observability/` | 1.3、2.2 |
| 架构图与数据流向 | 完整系统架构图（图 1）和观测数据流图（图 2） | 图 1、图 2、2.1 |
| 暴露 API 指标端点 | `@hono/otel` + OpenTelemetry SDK + Prometheus exporter，端口 9464 `/metrics` | 3.1、3.2 |
| 业务语义指标（选做） | `venue_reservations_{created,conflicts,cancelled}_total` | 3.3 |
| ServiceMonitor 或 PodMonitor，目标数与副本数一致 | ServiceMonitor `api`，3 个目标全部 `UP` | 3.5 |
| Dashboard 6 类面板与 PromQL | 12 个面板，由 Grafana Foundation SDK 生成 | 4 |
| 告警规则（选做） | PrometheusRule `venue-booking`，5 条规则 | 4.5、5.5 |
| 实验 A、B、C | A 正常负载；B 工作负载；C1 删除 API Pod；C2 数据库不可用 | 5 |

<div style="break-before: page"></div>

<img src="report-assets/diagrams/lab3-architecture.png" alt="Lab 3 完整系统架构" style="width: 86%; max-height: none">

图 1 Lab 3 完整系统架构，包含 Lab 2 的全部组件和本实验新增的观测组件。灰色实线表示应用流量、SQL 读写、Job 创建和日志采集；青色线表示流入 Prometheus、再流向 Grafana 的指标，由 Prometheus 每 15 秒主动拉取一次；虚线表示配置、环境变量注入和抓取目标选择。编号 ①–⑦ 按顺序跟随一次请求及其指标：用户打开网站，请求经前端和 Service `api` 到达后端并读写数据库，后端的指标被 Prometheus 采集，再由 Grafana 展示给团队成员。

<div style="break-before: page"></div>

<img src="report-assets/diagrams/lab3-observability.png" alt="Lab 3 观测数据流" style="width: 90%; max-height: none">

图 2 观测数据流（第 2 节 可观测性架构）。灰色实线表示请求和数据库读写，青色粗线表示指标数据的流向（由 Prometheus 主动拉取，再由 Grafana 查询读取），虚线表示配置关系（ServiceMonitor 匹配 Service `api` 的 metrics 端口并声明抓取目标，PrometheusRule 提供告警规则，Grafana sidecar 自动加载 ConfigMap 中的 Dashboard）。

## 1. 实验环境介绍

### 1.1 环境与版本

| 项目            | 内容                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------ |
| 主机            | Windows 11 Pro，Docker Desktop（WSL 2 后端），24 个 CPU、31 GB 内存，WSL 内存上限 20 GB           |
| Kubernetes 环境 | minikube v1.39.0，docker 驱动，`--cpus=6 --memory=10240`，容器运行时 containerd 2.3.4            |
| Kubernetes 版本 | 服务端 v1.37.0；kubectl v1.37.1，内置 Kustomize v5.8.1                                           |
| 节点数量        | 1（节点 `minikube`，同时承担控制面和工作负载）                                                   |
| Helm            | v4.3.3                                                                                           |
| 观测组件        | kube-prometheus-stack 93.4.0（Prometheus Operator v0.95.2），Prometheus v3.16.0，Grafana 13.3.1 |
| 负载工具        | k6（镜像 `grafana/k6:2.4.0`），在集群内以 Job 运行                                                |
| 应用镜像        | `venue-booking/api:3.0.1`、`venue-booking/frontend:3.0.1`、`postgres:18.7-alpine3.24`、`fluent/fluent-bit:5.2.0` |

实验指导建议的参数是 `--cpus=4 --memory=8192`。主机资源足够，本组给 minikube 分配了 6 个 CPU 和 10240 MB 内存，仍保持单节点。

主机资源、各组件镜像版本和 minikube 的资源限制记录在 `docs/report-assets/lab3/17-environment-extra.txt`（18:37:00 记录）。节点的 capacity 显示 24 个 CPU 和约 20 GiB 内存，这是 kubelet 读到的 WSL 虚拟机资源；minikube 容器本身被限制为 6 个 CPU 和 10 GiB（`docker inspect minikube`）。

### 1.2 安装结果

- `monitoring` 命名空间共有 5 个 Pod，全部处于 `Running` 状态，重启次数为 0。Alertmanager 已关闭，因此没有对应的 Pod（第 2.3 节）。
- Helm release 的修订号为 3（`helm history`，见 `17-environment-extra.txt`）：第 1 次安装（15:59:09）因 `kps-grafana` 未就绪（`Progress deadline exceeded`）失败，第 2 次（16:22:36）成功（第 7.2 节），第 3 次（17:01:46）是实验前更新 values 后执行的 `helm upgrade`。
- node-exporter 使用主机网络（Pod IP 即节点 IP `192.168.49.2`）和 9100 端口。Lab 2 的 DaemonSet 是 Fluent Bit，不占用 9100 端口，两者没有冲突。

以下输出摘自 `docs/report-assets/lab3/01-environment.txt`（2026 年 12 月 17 日 17:03:05 记录）：

```text
$ helm version --short
v4.3.3+gcd79a89

$ helm list -n monitoring
NAME	NAMESPACE 	REVISION	UPDATED                              	STATUS  	CHART                       	APP VERSION
kps 	monitoring	3       	2026-12-17 17:01:46.2050818 +0800 +08	deployed	kube-prometheus-stack-93.4.0	v0.95.2

$ kubectl get nodes -o wide
NAME       STATUS   ROLES           AGE   VERSION   INTERNAL-IP    EXTERNAL-IP   OS-IMAGE                         KERNEL-VERSION                              CONTAINER-RUNTIME
minikube   Ready    control-plane   88m   v1.37.0   192.168.49.2   <none>        Debian GNU/Linux 12 (bookworm)   6.18.58.1-microsoft-standard-WSL2 (amd64)   containerd://2.3.4

$ kubectl get pods -n monitoring -o wide
NAME                                                  READY   STATUS    RESTARTS   AGE   IP             NODE       ……
kps-grafana-679694dfc5-r764l                          3/3     Running   0          36m   10.244.0.46    minikube   ……
kps-kube-prometheus-stack-operator-597c48dc56-zwjsm   1/1     Running   0          63m   10.244.0.24    minikube   ……
kps-kube-state-metrics-dc46747f8-2g7rk                1/1     Running   0          63m   10.244.0.25    minikube   ……
kps-prometheus-node-exporter-82rrk                    1/1     Running   0          63m   192.168.49.2   minikube   ……
prometheus-kps-kube-prometheus-stack-prometheus-0     2/2     Running   0          33m   10.244.0.49    minikube   ……

$ kubectl get svc -n monitoring
NAME                                   TYPE        CLUSTER-IP       EXTERNAL-IP   PORT(S)             AGE
kps-grafana                            ClusterIP   10.97.212.196    <none>        80/TCP              63m
kps-kube-prometheus-stack-operator     ClusterIP   10.98.74.21      <none>        443/TCP             63m
kps-kube-prometheus-stack-prometheus   ClusterIP   10.97.207.190    <none>        9090/TCP,8080/TCP   63m
kps-kube-state-metrics                 ClusterIP   10.99.226.87     <none>        8080/TCP            63m
kps-prometheus-node-exporter           ClusterIP   10.105.108.255   <none>        9100/TCP            63m
prometheus-operated                    ClusterIP   None             <none>        9090/TCP            62m

$ kubectl get servicemonitor,prometheusrule -n monitoring
NAME                                                                        AGE
servicemonitor.monitoring.coreos.com/api                                    31m
servicemonitor.monitoring.coreos.com/kps-grafana                            63m
……
prometheusrule.monitoring.coreos.com/venue-booking                                                     31m
```

### 1.3 复现步骤

在仓库根目录用 Git Bash 执行以下命令（完整说明见 `README.md`）：

```bash
minikube start --driver=docker --cpus=6 --memory=10240

# Lab 2 应用：本地构建镜像并装入节点（secret.env 的准备同 Lab 2）
IMAGE_TAG=3.0.1 docker compose build api frontend
minikube image load venue-booking/api:3.0.1 venue-booking/frontend:3.0.1
kubectl apply -k deploy/k8s

# 观测组件：chart 固定为 93.4.0
helm upgrade --install kps oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack \
  --version 93.4.0 -n monitoring --create-namespace -f observability/kube-prometheus-stack/values.yaml
kubectl apply -k deploy/k8s/monitoring   # ServiceMonitor api
kubectl apply -k observability           # PrometheusRule venue-booking 和 Dashboard ConfigMap

# 负载：每次实验先删除上一次的 Job，再重新创建
kubectl -n venue-load delete job venue-load --ignore-not-found
kubectl apply -k scripts
```

## 2. 可观测性架构

### 2.1 观测数据流

第 2 节的观测数据流见报告开头的图 2，图中有四类指标来源：

- API 的 3 个副本在 9464 端口暴露 `/metrics`，内容包含 HTTP 请求直方图、业务计数器和进程指标，由 ServiceMonitor `api` 指定抓取目标。
- kubelet 内置的 cAdvisor 提供容器 CPU 和内存用量。
- kube-state-metrics 将 Deployment、StatefulSet、DaemonSet、Pod、Job、CronJob 的状态转换为指标。
- node-exporter 提供节点指标（本组 Dashboard 未使用）。

Prometheus 每 15 秒抓取一次指标并计算告警规则，Grafana 通过 Prometheus 数据源执行 PromQL。负载 Job 运行在独立的 `venue-load` 命名空间中，直接访问 Service `api`。包含前端、Fluent Bit 和报告 Job 的完整系统架构见图 1。

### 2.2 安装方式、命名空间与访问

| 项目         | 内容                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| 安装方式     | `helm upgrade --install`，chart 取自 OCI 仓库 `oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack`，版本固定为 93.4.0 |
| 配置文件     | `observability/kube-prometheus-stack/values.yaml`，文件头注释写有安装命令                                                        |
| 本组自定义资源 | `deploy/k8s/monitoring/`（ServiceMonitor `api`）和 `observability/`（PrometheusRule、Dashboard ConfigMap），各用一次 `kubectl apply -k` |
| 命名空间     | `monitoring`：观测组件和本组的 CR；`venue-booking`：Lab 2 应用；`venue-load`：k6 负载 Job                                         |
| 访问方式     | 端口转发，不对集群外开放                                                                                                         |

```bash
kubectl -n monitoring port-forward svc/kps-kube-prometheus-stack-prometheus 9090:9090   # http://localhost:9090
kubectl -n monitoring port-forward svc/kps-grafana 3000:80                              # http://localhost:3000
# Grafana 管理员 admin 的密码由 chart 生成，保存在 Secret kps-grafana 的 admin-password 键中
kubectl -n monitoring get secret kps-grafana -o jsonpath='{.data.admin-password}' | base64 -d
```

values 文件中没有设置 `adminPassword`，密码只在本地查看，不写入仓库、报告或截图。

ServiceMonitor 没有放进 `deploy/k8s/kustomization.yaml`，这样在未安装 Prometheus Operator CRD 的集群上（例如 CI 中的 kind），执行 `kubectl apply -k deploy/k8s` 仍能成功。

### 2.3 为本地环境所做的调整

| 配置 | 取值 | 原因 |
| ---- | ---- | ---- |
| `alertmanager.enabled` | `false` | 本实验只需要在 Prometheus 中看到告警状态，不需要发送通知，关闭以节省资源 |
| `kubeControllerManager`、`kubeScheduler`、`kubeEtcd`、`kubeProxy` | `enabled: false` | minikube 没有可供抓取的独立控制面端点，开启后这些目标只会显示 `DOWN` |
| `defaultRules.rules` 中对应的 6 组规则 | `false` | 上述组件已不抓取，它们的默认规则只会因目标缺失而报警 |
| `defaultRules.disabled.PrometheusNotConnectedToAlertmanagers` | `true` | 关闭 Alertmanager 后这条默认告警会一直触发 |
| `prometheusSpec.scrapeInterval`、`evaluationInterval` | `15s` | 与 ServiceMonitor 的间隔一致；3 分钟左右的故障能得到足够多的样本 |
| `prometheusSpec.retention`、`retentionSize` | `24h`、`2GB` | 实验只需要当天的数据，限制磁盘占用 |
| `prometheusSpec.resources` | 请求 250m / 512Mi，内存上限 2Gi | 只给 Prometheus 设置资源，其余组件使用 chart 默认值 |
| `*SelectorNilUsesHelmValues` | 保持默认 `true` | Prometheus 只选择带 `release: kps` 标签的 ServiceMonitor 和 PrometheusRule，本组的两个 CR 都带此标签 |
| Grafana sidecar | chart 默认（标签 `grafana_dashboard: "1"`） | Dashboard ConfigMap 带此标签即被自动导入 |

按上述配置部署后，Prometheus 的 Targets 页面中 12 个启用的抓取池全部为 `UP`（`02-prometheus-targets.txt`）。

此外，第一次安装时遇到网络中断，Grafana 和 Prometheus 镜像在节点内拉不下来，于是改为先在主机上 `docker pull` 这两个镜像，再用 `minikube image load` 装入节点（第 7.2 节）。

## 3. 指标接入与采集

### 3.1 指标库与端点

API 使用 Hono 和 oRPC，指标接入使用了以下库：

| 库 | 作用 |
| -- | ---- |
| `@hono/otel` | Hono 中间件，按 OpenTelemetry 语义约定记录 `http.server.request.duration` 直方图，带路由、方法和状态码属性 |
| `@opentelemetry/sdk-metrics` | `MeterProvider`，用 View 配置直方图的桶边界和属性白名单 |
| `@opentelemetry/exporter-prometheus` | 在独立端口 9464 上提供 Prometheus 文本格式的 `/metrics` |
| `@opentelemetry/host-metrics` | 进程 CPU 和内存指标（只开启 `process.cpu`、`process.memory` 两组，不采集节点级的 `system.*`） |

项目没有选用 `prom-client`。如果使用 `prom-client`，需要自己编写计时中间件和标签逻辑；使用 `@hono/otel` 则可以直接按 OpenTelemetry 语义约定生成指标名称和属性，并通过 `getRoute` 选项拿到真实的路由模板，无需手写计时中间件。

相关代码和配置改动如下：

- `apps/api/src/lib/metrics.ts`：创建 exporter（`host: "0.0.0.0"`，`port: 9464`，`preventServerStart: true`，`withoutScopeInfo: true`）、`MeterProvider` 和 HostMetrics，并导出业务计数器的工厂函数。
- `apps/api/src/server.ts`：在数据库迁移完成后创建 `MeterProvider`，调用 `exporter.startServer()`，并将 `MeterProvider` 和业务计数器传给 `createApp`；收到 SIGTERM 时随数据库连接一起关闭。报告 Job 的入口和普通测试不创建 provider；指标集成测试会创建 provider，但不调用 `startServer()`，不监听端口。
- `apps/api/src/app.ts`：在 `/api/*` 上注册 `httpInstrumentationMiddleware`（`disableTracing: true`，`captureActiveRequests: false`）。由于注册位置在 `/api/health` 之后，每 5 秒一次的就绪探针不会计入请求指标。
- `deploy/k8s/api.yaml`：在容器端口和 Service 端口中各增加一个名为 `metrics` 的 9464 端口。nginx 只转发 `/api`，指标端口不经过前端，也不对集群外开放。

指标端口与业务端口分开后，即使 `/api/health` 失败，`/metrics` 仍能正常抓取，这一点在实验 C2 中得到了验证（第 5.5 节）。

exporter 只会给计数器加上 `_total` 后缀，不加单位后缀，因此直方图名称是 `http_server_request_duration_*`，不含 `_seconds`。实际名称以抓取结果为准（节选自 `04-api-metrics-endpoint.txt`，负载中 17:06:03 记录）：

```text
$ MSYS_NO_PATHCONV=1 kubectl -n venue-booking exec deploy/web -- wget -qO- http://10.244.0.79:9464/metrics | grep -E '^(# TYPE|# HELP) (http_server|venue)'
# HELP venue_reservations_created_total description missing
# TYPE venue_reservations_created_total counter
# HELP venue_reservations_conflicts_total description missing
# TYPE venue_reservations_conflicts_total counter
# HELP venue_reservations_cancelled_total description missing
# TYPE venue_reservations_cancelled_total counter
# HELP http_server_request_duration Duration of HTTP requests in seconds
# TYPE http_server_request_duration histogram

$ ……| grep -E '^(http_server|venue_)'
venue_reservations_created_total 139
venue_reservations_conflicts_total 50
venue_reservations_cancelled_total 151
http_server_request_duration_count{http_request_method="GET",service_name="venue-booking-api",http_route="/venues",http_response_status_code="200"} 144
http_server_request_duration_sum{http_request_method="GET",service_name="venue-booking-api",http_route="/venues",http_response_status_code="200"} 0.19844343200000003
http_server_request_duration_bucket{http_request_method="GET",service_name="venue-booking-api",http_route="/venues",http_response_status_code="200",le="0.001"} 33
http_server_request_duration_bucket{http_request_method="GET",service_name="venue-booking-api",http_route="/venues",http_response_status_code="200",le="0.0025"} 139
……
http_server_request_duration_count{http_request_method="POST",service_name="venue-booking-api",http_route="/reservations",http_response_status_code="409"} 50
……
```

### 3.2 路由标签与标签白名单

oRPC 挂载在统一的 `app.use("/api/*")` 之后，Hono 看到的路由只有 `/api/*`，`@hono/otel` 默认会把所有请求记成同一个路由。为了记录具体接口，这里改由 oRPC 提供路由：

```ts
// apps/api/src/app.ts（节选）
clientInterceptors: [
  ({ context, procedure, next }) => {
    const path = procedure["~orpc"].route.path   // 如 /reservations/{id}/cancel
    if (path) context.setOperation?.(path)
    return next()
  },
  ……
],
……
httpInstrumentationMiddleware({
  meterProvider,
  serviceName: "venue-booking-api",
  disableTracing: true,
  captureActiveRequests: false,
  getRoute: (c) => c.get("operation") ?? "/unmatched",
})
```

第一个 oRPC 拦截器把过程定义中的路由模板写入 Hono 上下文的 `operation`，中间件在请求结束时通过 `getRoute` 读出。路由模板不含 `/api` 前缀，路径参数保持 `{id}` 形式，标签基数仅由接口数量决定。未匹配到任何过程的请求（包括请求体无法解析、在拦截器之前就失败的请求）统一记为 `/unmatched`。

直方图的 View 使用 `createAllowListAttributesProcessor`，只保留 `http.route`、`http.request.method`、`http.response.status_code`、`error.type`（只在 5xx 时出现）和 `service.name`。预约人姓名、请求参数和预约编号都不会进入标签。

延迟桶边界显式设为 0.001、0.0025、0.005、0.01、0.025、0.05、0.1、0.25、0.5、1、2.5、5 秒。默认边界从 5 ms 起，但本 API 多数请求都在 5 ms 以内（实验 A 中 `GET /venues` 的 P95 约 2.4 ms），使用默认桶时，多数请求落在前一两个桶内，P95 只是桶内线性插值得到的 4.75 ms、9.75 ms 这类固定值（第 7.2 节）。

### 3.3 业务指标

三个业务计数器通过 OpenTelemetry Meter 创建，单位为 `{reservation}`，抓取后的名称分别为 `venue_reservations_created_total`、`venue_reservations_conflicts_total` 和 `venue_reservations_cancelled_total`。计数逻辑位于 `apps/api/src/routers/reservations.ts`：

- 创建：插入预约的事务提交后加 1，事务回滚不计数。
- 冲突：数据库排他约束拒绝插入后，在抛出 `RESERVATION_CONFLICT`（409）之前加 1。如果此时查不到冲突的预约（冲突的预约刚被取消），会先重试一次插入；重试仍被排他约束拒绝时同样加 1。
- 取消：带 `status = 'confirmed'` 条件的更新语句返回一行时加 1，重复取消已取消的预约不计数。

每个计数器在创建时都会先执行一次 `add(0)`，使服务启动后尚未收到请求时序列就已存在且值为 0（见 `04-api-metrics-endpoint.txt` 17:03:08 的空闲记录）。计数器通过 `AppContext` 的可选字段传给路由，报告 Job 和普通测试不传入，只有指标集成测试传入。

集成测试 `tests/integration/metrics.test.ts` 不监听端口，直接序列化 exporter 收集到的数据进行断言：确认路由标签保持模板形式（如 `/reservations/{id}/cancel`）且不出现 `/api/*`，验证创建、409、取消和重复取消后三个计数器的增量，同时检查直方图桶存在且所有标签都在白名单内。

### 3.4 主要指标

Prometheus 抓取 API 指标时会附加目标标签 `namespace`、`service`、`pod`、`instance`、`job`、`container`、`endpoint`，下表不再重复列出。

| 指标名称 | 来源组件 | 类型 | 主要标签 | 含义 |
| -------- | -------- | ---- | -------- | ---- |
| `http_server_request_duration_bucket` | API（`@hono/otel`） | Histogram | `http_route`、`http_request_method`、`http_response_status_code`、`le` | 请求耗时落在各个桶内的累计次数，用于 P95 |
| `http_server_request_duration_count` | API（`@hono/otel`） | Histogram（计数部分） | `http_route`、`http_request_method`、`http_response_status_code` | 请求总数，用于请求速率、状态码分布和错误比例 |
| `http_server_request_duration_sum` | API（`@hono/otel`） | Histogram（总和部分） | 同上 | 请求耗时总和（秒），与 `_count` 相除得平均耗时 |
| `venue_reservations_created_total` | API（业务计数器） | Counter | 只有目标标签 | 成功创建的预约数 |
| `venue_reservations_conflicts_total` | API（业务计数器） | Counter | 只有目标标签 | 因时间冲突被拒绝（409）的预约请求数 |
| `venue_reservations_cancelled_total` | API（业务计数器） | Counter | 只有目标标签 | 实际被取消的预约数 |
| `up` | Prometheus | Gauge | `namespace`、`service`、`pod` | 最近一次抓取是否成功（1 或 0） |
| `container_cpu_usage_seconds_total` | kubelet / cAdvisor | Counter | `namespace`、`pod`、`container`、`image` | 容器累计使用的 CPU 秒数 |
| `container_memory_working_set_bytes` | kubelet / cAdvisor | Gauge | `namespace`、`pod`、`container`、`image` | 容器工作集内存 |
| `kube_deployment_spec_replicas` | kube-state-metrics | Gauge | `namespace`、`deployment` | Deployment 期望副本数 |
| `kube_deployment_status_replicas_available` | kube-state-metrics | Gauge | `namespace`、`deployment` | Deployment 可用副本数 |
| `kube_deployment_status_replicas_ready` | kube-state-metrics | Gauge | `namespace`、`deployment` | Deployment 就绪副本数（告警使用） |
| `kube_statefulset_replicas` | kube-state-metrics | Gauge | `namespace`、`statefulset` | StatefulSet 期望副本数 |
| `kube_statefulset_status_replicas_available`、`kube_statefulset_status_replicas_ready` | kube-state-metrics | Gauge | `namespace`、`statefulset` | StatefulSet 可用、就绪副本数 |
| `kube_daemonset_status_desired_number_scheduled` | kube-state-metrics | Gauge | `namespace`、`daemonset` | DaemonSet 期望 Pod 数 |
| `kube_daemonset_status_number_ready` | kube-state-metrics | Gauge | `namespace`、`daemonset` | DaemonSet 就绪 Pod 数 |
| `kube_pod_container_status_restarts_total` | kube-state-metrics | Counter | `namespace`、`pod`、`container` | 容器累计重启次数 |
| `kube_pod_container_status_ready` | kube-state-metrics | Gauge | `namespace`、`pod`、`container` | 容器是否就绪（实验 C 的辅助查询） |
| `kube_job_status_active` | kube-state-metrics | Gauge | `namespace`、`job_name` | Job 正在运行的 Pod 数 |
| `kube_job_status_start_time`、`kube_job_status_completion_time` | kube-state-metrics | Gauge | `namespace`、`job_name` | Job 开始、完成时刻（Unix 秒） |
| `kube_job_complete`、`kube_job_failed` | kube-state-metrics | Gauge | `namespace`、`job_name`、`condition` | Job 的 Complete、Failed 条件 |
| `kube_cronjob_status_last_schedule_time`、`kube_cronjob_status_last_successful_time` | kube-state-metrics | Gauge | `namespace`、`cronjob` | CronJob 最近一次调度、最近一次成功的时刻 |
| `kube_cronjob_next_schedule_time` | kube-state-metrics | Gauge | `namespace`、`cronjob` | 下一次调度时刻（实验 B 的辅助查询） |
| `kube_node_info` | kube-state-metrics | Gauge | `node` | 每个节点一条，用于统计节点数 |
| `ALERTS` | Prometheus | Gauge | `alertname`、`alertstate` | 处于 pending 或 firing 状态的告警 |

### 3.5 抓取配置与 Targets

API 的指标抓取配置如下：

```yaml
# deploy/k8s/monitoring/api-servicemonitor.yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: api
  namespace: monitoring
  labels:
    release: kps # the Prometheus from the kps release only selects ServiceMonitors with this label
spec:
  namespaceSelector:
    matchNames: [venue-booking]
  selector:
    matchLabels:
      app.kubernetes.io/name: api
  endpoints:
    - port: metrics
      path: /metrics
      interval: 15s
      scrapeTimeout: 5s
```

这里选用 ServiceMonitor（没有使用 PodMonitor），主要原因和配置要点如下：

- Lab 2 已有 Service `api`，增加命名端口 `metrics` 后，ServiceMonitor 可直接按 Service 的标签和端口名选择目标，无需额外维护 Pod 标签选择器。
- 单个对象即可覆盖全部副本：Prometheus 从 Service 的端点列表中发现每个 Pod，副本增减或 Pod 重建时目标会自动跟随（实验 C1）。
- 对象带有 `release: kps` 标签，能直接匹配 chart 默认的选择规则，不需要修改 Helm values。

![Prometheus Targets 页面](report-assets/lab3-01-prometheus-targets.png)

图 3 Prometheus 的 Status → Target health 页面，抓取池 `serviceMonitor/monitoring/api/0` 显示 3 / 3 up，3 个目标均为 `UP`。该页面只显示相对时间（Last scrape），截图于全部实验结束后的 18:34 截取，因此包含实验 C1 中重建的 Pod `api-754f995cc7-h7rts`。

实验开始前的抓取记录如下（`02-prometheus-targets.txt`，17:03:07）：

```text
serviceMonitor/monitoring/api/0                                        up=3 down=0
……
api targets:
http://10.244.0.77:9464/metrics up pod=api-754f995cc7-vtbm8 service=api lastScrape=2026-12-17T09:02:55.176413408Z duration=0.0029s
http://10.244.0.79:9464/metrics up pod=api-754f995cc7-dw74f service=api lastScrape=2026-12-17T09:03:06.866795307Z duration=0.0026s
http://10.244.0.80:9464/metrics up pod=api-754f995cc7-rfc4z service=api lastScrape=2026-12-17T09:03:04.625970288Z duration=0.0027s

$ promql: count(up{namespace="venue-booking",service="api"}==1)
{} 3
```

抓取目标数 3 与 Deployment `api` 的 3 个副本一致，每个目标对应一个 Pod 的 `IP:9464`。同一时刻 `up{namespace="venue-booking"}` 还返回一条值为 0 的序列，属于约 40 秒前滚动更新中被替换的 3.0.0 版本 Pod `api-649f85c754-dmbs2`，按 `==1` 计数不受影响。

Operator 生成的抓取配置（`17-environment-extra.txt` 中 `serviceMonitor/monitoring/api/0` 一段）采用 `role: endpoints`，relabel 规则只会丢弃处于 `Failed` 或 `Succeeded` 阶段的 Pod，不按就绪状态过滤。因此未就绪（NotReady）的 API Pod 仍是抓取目标，实验 C2 中三个 Pod 全部 NotReady 时，3 个目标仍显示为 `UP`。

## 4. Grafana Dashboard 说明

### 4.1 Dashboard 整体

Dashboard `Venue Booking`（uid 为 `venue-booking`）由 `observability/dashboards/venue-booking.ts` 通过 Grafana Foundation SDK 的类型化构建器生成，运行 `bun run dashboard` 写出 `observability/dashboards/venue-booking.json`。随后，`observability/kustomization.yaml` 使用 `configMapGenerator` 将该 JSON 打包为 ConfigMap `venue-booking-dashboard`（带标签 `grafana_dashboard: "1"`），由 Grafana 的 sidecar 自动导入；配置关闭了名称哈希后缀，修改后 sidecar 会更新同一个 Dashboard。

- 所有面板均为时间序列类型，数据源 uid 为 `prometheus`，最小间隔 15 秒，默认显示最近 30 分钟并每 15 秒刷新一次，没有模板变量。
- 曲线颜色按序列名称分配，同一个 Pod 在各个面板中颜色一致；2xx 用绿色，409 用琥珀色，其他 4xx 用橙色，5xx 用红色；期望副本数用虚线表示。
- `bun run check-panels`（`observability/check-panels.ts`）把每个查询中的 `$__rate_interval` 替换为 `1m`，在 Prometheus 上执行最近 30 分钟的范围查询，当查询出错、结果为空或没有有限值时报错退出。

<div style="break-before: page"></div>

<img src="report-assets/lab3-02-dashboard-overview.png" alt="Dashboard 整体" style="width: 60%; max-height: none">

图 4 Dashboard 整体，时间范围 2026-12-17 17:03:00 至 17:15:00（实验 A 和实验 B 的前半段），各面板的 PromQL 见第 4.2 节。图例中数值为 0 的 `api-649f85c754-*` 和 `web-7c47968fcf-jbf7v` 是实验前滚动更新中被替换的旧版本 Pod。

### 4.2 面板说明

下表中的 PromQL 与 `venue-booking.json` 中的查询一致。“观察结果”取自实验 A（17:04:58 至 17:13:01）和实验 B，Pod restarts 一行另外涵盖实验 C1 和 C2，具体数值见第 5 节引用的证据文件。

| 面板名称 | PromQL | 含义 | 本组观察到的结果 |
| -------- | ------ | ---- | ---------------- |
| Request rate by pod | `sum by(pod)(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval]))` | 每个 API Pod 每秒处理的请求数 | 负载平台期 3 个 Pod 分别约 9.6、10.0、9.9 req/s，分布均匀 |
| Responses by status | 2xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"2.."}[$__rate_interval])) or vector(0))`<br>409：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code="409"}[$__rate_interval])) or vector(0))`<br>Other 4xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"4..",http_response_status_code!="409"}[$__rate_interval])) or vector(0))`<br>5xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"5.."}[$__rate_interval])) or vector(0))` | 按状态码类别的请求速率，409 单独成一条 | 2xx 约 26.5 req/s，409 约 2.9 req/s，其他 4xx 和 5xx 为 0 |
| Error ratio | 409：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code="409"}[$__rate_interval])) or vector(0)) / (sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval])) > 1)`<br>Other 4xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"4..",http_response_status_code!="409"}[$__rate_interval])) or vector(0)) / (sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval])) > 1)`<br>5xx：`(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"5.."}[$__rate_interval])) or vector(0)) / (sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[$__rate_interval])) > 1)` | 409、其他 4xx、5xx 各占全部请求的比例；虚线是 5xx 告警阈值 5% | 409 约 10%，与负载脚本“每 3 次迭代重复一次预约”一致；5xx 为 0 |
| P95 latency by route | `histogram_quantile(0.95, sum by(le,http_request_method,http_route)(rate(http_server_request_duration_bucket{namespace="venue-booking",service="api"}[$__rate_interval])))` | 每个接口（方法 + 路由模板）的 95 分位耗时 | `GET /venues` 约 2.4 ms，`POST /reservations` 约 15.5 ms，`POST /reservations/{id}/cancel` 约 9.5 ms |
| Booking activity | Created：`sum(rate(venue_reservations_created_total{namespace="venue-booking",service="api"}[$__rate_interval]))`<br>Conflicts (409)：`sum(rate(venue_reservations_conflicts_total{namespace="venue-booking",service="api"}[$__rate_interval]))`<br>Cancelled：`sum(rate(venue_reservations_cancelled_total{namespace="venue-booking",service="api"}[$__rate_interval]))` | 每秒创建、冲突、取消的预约数 | 创建与取消重合，约 8.8 次/秒；冲突约 2.9 次/秒。运行结束时计数器总数与 k6 统计完全相同 |
| Pod CPU (cores) | `sum by(pod)(rate(container_cpu_usage_seconds_total{namespace="venue-booking",container!="",image!=""}[$__rate_interval]))` | `venue-booking` 中每个 Pod 使用的 CPU 核数 | API 从空闲时 0.002 至 0.003 核升到 0.020 至 0.026 核；`postgres-0` 从 0.008 升到 0.046 核；`web` 不变 |
| Pod memory | `sum by(pod)(container_memory_working_set_bytes{namespace="venue-booking",container!="",image!=""})` | 每个 Pod 的工作集内存 | API 从 35.5 至 37.0 MiB 升到 52.5 至 53.8 MiB；`postgres-0` 从 56.6 MiB 升到 74.0 MiB |
| Replicas desired vs available | `kube_deployment_status_replicas_available{namespace="venue-booking"}`<br>`kube_statefulset_status_replicas_available{namespace="venue-booking"}`<br>`kube_deployment_spec_replicas{namespace="venue-booking"}`<br>`kube_statefulset_replicas{namespace="venue-booking"}` | Deployment 和 StatefulSet 的期望副本数（虚线）与可用副本数 | `api` 3/3、`web` 2/2、`postgres` 1/1，与 `kubectl get` 一致 |
| DaemonSet desired vs ready | `kube_daemonset_status_number_ready{namespace="venue-booking"}`<br>`kube_daemonset_status_desired_number_scheduled{namespace="venue-booking"}` | DaemonSet 的期望 Pod 数与就绪 Pod 数 | `fluent-bit` 期望 1、就绪 1，等于节点数 1 |
| Pod restarts (current pods) | `sum by(pod)(kube_pod_container_status_restarts_total{namespace="venue-booking",pod!~"venue-report-.*"})` | 当前存在的每个 Pod（不含报告 Job 的 Pod）的累计重启次数；Pod 被删除后其序列随之消失 | 各实验期间都为 0，包括实验 C2 中 API Pod 未就绪的 3 分钟 |
| Report Jobs | Active：`sum(kube_job_status_active{namespace="venue-booking",job_name=~"venue-report-.*"}) or vector(0)`<br>Succeeded (last 5 min)：`count(kube_job_status_completion_time{namespace="venue-booking",job_name=~"venue-report-.*"} > time() - 300) or vector(0)`<br>Failed (last 5 min)：`count((kube_job_status_start_time{namespace="venue-booking",job_name=~"venue-report-.*"} > time() - 300) and on(job_name) (kube_job_failed{namespace="venue-booking",job_name=~"venue-report-.*",condition="true"} == 1)) or vector(0)` | 正在运行的报告 Job 数，最近 5 分钟内完成的成功 Job 数，最近 5 分钟内启动且已失败的 Job 数 | 成功数随每 2 分钟一次的定时任务在 2 和 3 之间交替，17:14 手动 Job 完成后为 4；失败数为 0 |
| CronJob age (every 2 min) | Since last schedule：`time() - kube_cronjob_status_last_schedule_time{namespace="venue-booking",cronjob="venue-report"}`<br>Since last success：`time() - kube_cronjob_status_last_successful_time{namespace="venue-booking",cronjob="venue-report"}` | 距上次调度和上次成功的秒数；虚线是 120 秒的调度周期 | 两条锯齿线在 120 秒以内往复，成功比调度晚约 3 秒；按 15 秒采样，谷底约为 10 至 15 秒，不会落到 0 |

### 4.3 计算方式与时间窗口

| 类别 | 计算方式 |
| ---- | -------- |
| 请求速率 | `rate()` 计算 `_count` 计数器在窗口内的每秒增量，再按 `pod` 或状态码 `sum` |
| 错误比例 | 某类状态码的速率除以全部请求的速率。分子加 `or vector(0)`，从未出现过该状态码时显示 0 而不是无数据；分母加 `> 1`，总速率不超过 1 req/s 时不出点，避免空闲时两三个请求就画出 50% 的比例和 0/0 |
| 响应时间 | 对 `_bucket` 取 `rate()`，按 `le`、方法和路由求和后用 `histogram_quantile(0.95, …)` 估计 P95。结果是在所在桶内线性插值得到的估计值，精度取决于桶边界（第 3.2 节） |
| 业务计数 | 业务计数器的 `rate()`；实验中需要总数时直接读取计数器的累计值 |
| 资源 | CPU 为 `container_cpu_usage_seconds_total` 的 `rate()`（单位：核）；内存为工作集瞬时值。`container!=""` 和 `image!=""` 去掉 cAdvisor 的 Pod 级汇总和 pause 容器 |
| 工作负载与任务 | kube-state-metrics 的状态值直接作图；Job 面板中成功数按完成时刻、失败数按开始时刻与 `time()` 比较，只统计最近 5 分钟 |

时间窗口设置如下：

- Grafana 面板使用 `[$__rate_interval]`。Grafana 会按数据源的抓取间隔（15 秒）和查询步长计算窗口，最小为 4 个抓取间隔（即 1 分钟）；当时间范围拉长、步长增大时窗口也随之变大，不会因窗口小于步长而漏掉样本。
- 证据文件中的即时查询和告警规则固定使用 `[1m]`。按每 15 秒抓取一次算，1 分钟内有 4 个样本，满足 `rate()` 至少需要 2 个样本的要求。实验 C2 的故障持续约 3 分钟，1 分钟窗口能在故障开始后 1 分钟内反映出变化，而 `[5m]` 会把 3 分钟的中断摊平。
- 实验 A 计算整个平台期的平均值时使用 `[7m]`，与 7 分钟的平台期时长一致。

### 4.4 与 Lab 2 资源设计的对应

| 面板 | 对应的 Lab 2 资源 | 对照 |
| ---- | ----------------- | ---- |
| Pod CPU、Pod memory | `venue-booking` 中全部 Pod：`api` ×3、`web` ×2、`postgres-0`、`fluent-bit`、报告 Job 的 Pod | Lab 2 中 `api` 的内存上限为 256Mi，负载下工作集约 54 MiB；k6 放在 `venue-load` 命名空间，不计入 |
| Replicas desired vs available | Deployment `api`（3）、`web`（2），StatefulSet `postgres`（1） | 与 Lab 2 的副本设计一一对应 |
| DaemonSet desired vs ready | DaemonSet `fluent-bit` | 单节点集群，期望 1、就绪 1 |
| Pod restarts (current pods) | 除报告 Job 外的所有 Pod | Lab 2 的 API 存活探针使用 `tcpSocket`，数据库中断不会导致 API 重启，实验 C2 中重启数保持 0 |
| Report Jobs、CronJob age | 手动报告 Job、CronJob `venue-report`（`*/2 * * * *`） | 用 `job_name=~"venue-report-.*"` 同时覆盖手动和定时 Job；120 秒虚线对应演示周期 |

### 4.5 告警规则

PrometheusRule `venue-booking`（`observability/rules/venue-booking.yaml`）的规则组每 15 秒计算一次，所有告警都带 `team: venue-booking` 标签：

| 告警 | 表达式 | for | 级别 |
| ---- | ------ | --- | ---- |
| ApiUnderReplicated | `kube_deployment_status_replicas_available{namespace="venue-booking",deployment="api"} < kube_deployment_spec_replicas{namespace="venue-booking",deployment="api"}` | 15s | warning |
| ApiUnavailable | `kube_deployment_status_replicas_ready{namespace="venue-booking",deployment="api"} == 0` | 30s | critical |
| PostgresUnavailable | `kube_statefulset_status_replicas_ready{namespace="venue-booking",statefulset="postgres"} == 0` | 30s | critical |
| ApiHigh5xx | `(sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"5.."}[1m])) / sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[1m]))) > 0.05 and sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[1m])) > 1` | 15s | warning |
| ReportJobFailed | `kube_job_failed{namespace="venue-booking",job_name=~"venue-report-.*",condition="true"} == 1 and on(job_name) (time() - kube_job_status_start_time{namespace="venue-booking",job_name=~"venue-report-.*"}) < 900` | 15s | warning |

- ApiHigh5xx 要求总速率超过 1 req/s，避免两个请求中失败一个就触发告警。
- ReportJobFailed 只统计 15 分钟内开始的 Job。按 Lab 2 的设置，失败的 Job 最多保留 1 小时（`ttlSecondsAfterFinished: 3600`；CronJob 还只保留最近 3 个失败的 Job，`failedJobsHistoryLimit: 3`），不加该条件的话，一次失败可能让告警持续 1 小时。
- `observability/rules/venue-booking.test.yaml` 中每条规则都覆盖触发和不触发两种情况，使用 `prom/prometheus:v3.16.0` 镜像中的 `promtool test rules` 执行。

![Prometheus Rules 页面](report-assets/lab3-10-prometheus-rules.png)

图 5 Prometheus 的 Rules 页面，`venue-booking` 规则组的 5 条规则均为 OK，截图时没有告警处于 pending 或 firing。

## 5. 观测实验与结果分析

### 5.1 实验总览

以下所有时间均为 2026 年 12 月 17 日东八区时间。原始输出保存在 `docs/report-assets/lab3/`，代码块中的“……”表示省略的行。k6 Job 每次采用相同的负载模型：30 秒升到 9 个虚拟用户（VU），保持 7 分钟，再用 30 秒降到 0。

| 实验 | 时间范围 | 操作 | 证据文件 |
| ---- | -------- | ---- | -------- |
| 准备 | 17:01:46 至 17:04:56 | `helm upgrade`，部署 API 3.0.1，空闲基线 | 01 至 05 |
| A 正常负载 | 17:04:58 至 17:13:01 | k6 Job `venue-load` | 05 至 10 |
| B 工作负载 | 17:13:59 至 17:18:00 | kubectl 与指标对照，手动报告 Job，等待 CronJob | 11 至 13 |
| C1 删除 API Pod | 17:18:37 至 17:26:41 | 负载中删除 `api-754f995cc7-dw74f` | 14 |
| C2 数据库不可用 | 17:31:46 至 17:39:48 | 负载中把 `postgres` 缩容到 0，3 分钟后恢复 | 15 |
| 收尾 | 17:43:46 至 17:44:03 | 健康检查 | 16 |

### 5.2 实验 A：正常业务负载

#### 目的与步骤

本实验在正常业务负载下，观察请求速率、状态码分布与响应时间，同时查看 3 个 API 副本之间的请求分担和资源变化。

负载脚本 `scripts/load-test.ts` 由 k6 v2 直接运行（原生支持 TypeScript），通过 ConfigMap 挂载到 `venue-load` 命名空间里的 Job（`scripts/load-test-job.yaml`）。Job 在集群内访问 `http://api.venue-booking:3000/api`，经 Service `api` 分发，不经过端口转发。每个 VU 按编号轮流选用 5 个开放场地，同一场地上并发的 VU 用不同的日期错开，请求超时 5 秒；每次迭代依次查询场地列表、创建预约，每 3 次迭代把同一预约重复提交一次（必然返回 409），最后取消刚创建的预约。创建失败时脚本等待 1 秒后结束本次迭代，不再重复提交和取消。

```ts
// scripts/load-test.ts（节选）
export const options: Options = {
  stages: [
    { duration: "30s", target: 9 },
    { duration: "7m", target: 9 },
    { duration: "30s", target: 0 },
  ],
  noConnectionReuse: true,   // 每个请求新建连接，kube-proxy 按连接在 3 个 Pod 之间分发
  thresholds: {
    checks: ["rate>0.99"],
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1000"],
  },
}
……
  const list = http.get(`${baseUrl}/venues`, params)                       // 读请求
  const created = http.post(`${baseUrl}/reservations`, body, jsonParams)   // 写请求，期望 201
  ……
  if (__ITER % 3 === 0) {
    // 每 3 次迭代把同一预约再提交一次，只有 409 算作预期结果
    const repeated = http.post(`${baseUrl}/reservations`, body, {
      ...jsonParams,
      responseCallback: http.expectedStatuses(409),
    })
  }
  const cancelled = http.post(`${baseUrl}/reservations/${created.json("id")}/cancel`, ……)
  sleep(1)
```

```text
$ kubectl apply -k scripts  # at 2026-12-17 17:04:57 UTC+8 (epoch 1797498297)
namespace/venue-load created
configmap/venue-load-script-c4g985fdft created
job.batch/venue-load created
```

Job 从 17:04:58 运行到 17:13:01，平台期为 17:05:27 至 17:12:27。后续对比中，空闲基线取 17:04:56，平台期中点取 17:08:57。

#### k6 结果

13297 个请求全部成功，包括查询场地 3989 个（含 `setup()` 中的 1 个）、创建 3988 个、取消 3988 个，以及预期的 409 共 1332 个。以下节选自 `06-load-a2-k6-summary.txt`：

```text
    checks
    ✓ 'rate>0.99' rate=100.00%
    http_req_duration
    ✓ 'p(95)<1000' p(95)=10.22ms
    http_req_failed
    ✓ 'rate<0.01' rate=0.00%
……
    http_req_duration..............: avg=5.35ms min=838.79µs med=5.47ms max=56.05ms p(90)=8.65ms p(95)=10.22ms
    http_req_failed................: 0.00%  0 out of 13297
    http_reqs......................: 13297  27.694148/s
    iterations.....................: 3988   8.305954/s
……
running (8m00.1s), 0/9 VUs, 3988 complete and 0 interrupted iterations
```

#### 请求速率与多副本分布

- 空闲时（17:04:56）此前没有收到过请求，查询结果为空；k6 用 30 秒升到 9 个 VU，由于速率按 1 分钟窗口计算，面板上的总速率约 1 分钟后（17:06 前后）才稳定在约 29 req/s，平台期保持平稳，负载结束后回落到 0（17:14:00 查询为 0）。
- 平台期内 3 个 Pod 的平均速率为 9.6、10.0、9.9 req/s，相差不到 4%。k6 为每个请求新建 TCP 连接，kube-proxy 按连接选择端点，请求因此均匀落在 3 个副本上；单分钟窗口内仍有起伏，中点时为 8.8、10.6、9.9 req/s。
- 业务计数器呈现同样的分布：3 个 Pod 分别创建了 1305、1379、1304 个预约（`10-load-a6-business-counters.txt`）。

![实验 A 的请求与延迟](report-assets/lab3-03-a-traffic.png)

图 6 实验 A 的 Traffic 与 Errors & latency 两行，时间范围 17:04:00 至 17:14:00。

![实验 A 各 Pod 的请求速率查询](report-assets/lab3-13-a-explore-rate.png)

图 7 Grafana Explore，查询 `sum by(pod)(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[1m]))`，时间范围 17:04:00 至 17:14:00。平台期 3 个 Pod 的曲线交错在 10 req/s 附近。

`07-load-a3-request-rate-status.txt`：

```text
# 平台期中点 17:08:57，[1m] 窗口
$ promql: sum by(pod)(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[1m]))
{pod=api-754f995cc7-rfc4z} 8.822222222222221
{pod=api-754f995cc7-dw74f} 10.555555555555554
{pod=api-754f995cc7-vtbm8} 9.933333333333332

# 平台期平均：17:12:27 时刻的 [7m] 窗口
$ promql: sum by(pod)(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[7m]))
{pod=api-754f995cc7-rfc4z} 9.612345679012344
{pod=api-754f995cc7-dw74f} 9.958024691358025
{pod=api-754f995cc7-vtbm8} 9.85925925925926

$ promql: sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[7m]))
{} 29.429629629629627
```

#### 状态码分布与预约冲突

- 预约冲突同时反映在两组指标中：HTTP 指标中是 `POST /reservations` 的 409，业务指标中是 `venue_reservations_conflicts_total`。两者均为 1332，与 k6 发出的重复请求数一致。
- 409 约占全部请求的 10%（1332 / 13297 = 10.0%），Error ratio 面板中的 409 曲线稳定在 10% 左右，5xx 和其他 4xx 均为 0。409 是预期的业务结果，所以 5% 的告警阈值只用于 5xx。
- 计数器的累计值与 k6 统计完全一致。同一时刻用 `sum(increase(venue_reservations_created_total[10m]))` 计算得到 4045，偏高约 1.4%：`increase()` 会把窗口内首末样本之间的增量外推到整个 10 分钟窗口，结果是估计值，需要精确总数时应读取累计值。

```text
# 07-load-a3-request-rate-status.txt，[7m] 平台期平均
{http_response_status_code=201} 8.822222222222223
{http_response_status_code=200} 17.66172839506173
{http_response_status_code=409} 2.945679012345679

# 平台期中点的 409 比例
$ promql: sum(rate(…{…,http_response_status_code="409"}[1m])) / sum(rate(…[1m]))
{} 0.10083396512509478
```

```text
# 10-load-a6-business-counters.txt，17:13:30 记录（负载已于 17:13:01 结束），查询时刻参数为 17:14:30
$ promql: sum(venue_reservations_created_total)
{} 3988
$ promql: sum(venue_reservations_conflicts_total)
{} 1332
$ promql: sum(venue_reservations_cancelled_total)
{} 3988
$ promql: sum by(http_response_status_code,http_route)(http_server_request_duration_count{namespace="venue-booking",service="api"})
{http_response_status_code=201,http_route=/reservations} 3988
{http_response_status_code=200,http_route=/reservations/{id}/cancel} 3988
{http_response_status_code=200,http_route=/venues} 3989
{http_response_status_code=409,http_route=/reservations} 1332
```

#### 响应时间

- 整体 P95 约 9.8 ms，与 k6 在客户端测得的 10.22 ms 接近；平台期中点的平均耗时为 4.8 ms。
- 只读的 `GET /venues` 最快（P95 约 2.4 ms）。创建预约最慢（平台期 `[7m]` 约 15.5 ms），它要在事务中锁定场地行、检查容量并插入。平台期中点的 `[1m]` 窗口内，`POST /reservations` 整体约 17.4 ms，其中被拒绝的 409 约 9.7 ms，快于成功的 201（约 19.0 ms），可能是因为 409 的插入在排他约束处就失败，没有完成写入。
- 负载期间 P95 没有随时间上升的趋势，9 个 VU 远未让 API 或数据库达到饱和。

```text
# 08-load-a4-latency-p95.txt，平台期平均（17:12:27 时刻的 [7m] 窗口）
$ promql: histogram_quantile(0.95, sum by(le,http_route)(rate(http_server_request_duration_bucket{namespace="venue-booking",service="api"}[7m])))
{http_route=/venues} 0.002394032257143857
{http_route=/reservations} 0.015457104557640747
{http_route=/reservations/{id}/cancel} 0.009530046674445743

$ promql: histogram_quantile(0.95, sum by(le)(rate(http_server_request_duration_bucket{namespace="venue-booking",service="api"}[7m])))
{} 0.009793318543737635

# 平台期中点（17:08:57，[1m]），POST 请求按状态码分开
$ promql: histogram_quantile(0.95, sum by(le,http_route,http_response_status_code)(rate(http_server_request_duration_bucket{namespace="venue-booking",service="api",http_request_method="POST"}[1m])))
{http_response_status_code=201,http_route=/reservations} 0.019045000000000006
{http_response_status_code=200,http_route=/reservations/{id}/cancel} 0.009774305555555555
{http_response_status_code=409,http_route=/reservations} 0.009663043478260868

# 平台期中点的平均耗时
$ promql: sum(rate(http_server_request_duration_sum{namespace="venue-booking",service="api"}[1m]))/sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[1m]))
{} 0.004830391652008543
```

#### CPU 与内存

- 3 个 API Pod 的 CPU 都升到约 10 倍，内存各增加约 17 MiB，与请求分布一致。`postgres-0` 的 CPU 增加最多，每次预约都要经过一次事务。
- `web` 没有变化：k6 直接访问 Service `api`，不经过前端。
- `fluent-bit` 的 CPU 也有上升：API 每个请求输出一行日志，由它采集。
- 绝对用量很小，3 个 API Pod 合计约 0.07 核，远低于 minikube 的 6 个 CPU。

![实验 A 的资源使用](report-assets/lab3-04-a-resources.png)

图 8 实验 A 的 Resources 行，时间范围 17:03:00 至 17:15:00。

`09-load-a5-cpu-memory.txt` 中空闲（17:04:56）与负载（17:08:57）两个时刻的对比：

| Pod | CPU 空闲（核） | CPU 负载（核） | 内存空闲 | 内存负载 |
| --- | -------------- | -------------- | -------- | -------- |
| `api-754f995cc7-vtbm8` | 0.0029 | 0.0258 | 36.6 MiB | 53.8 MiB |
| `api-754f995cc7-rfc4z` | 0.0021 | 0.0200 | 37.0 MiB | 53.8 MiB |
| `api-754f995cc7-dw74f` | 0.0020 | 0.0264 | 35.5 MiB | 52.5 MiB |
| `postgres-0` | 0.0085 | 0.0457 | 56.6 MiB | 74.0 MiB |
| `fluent-bit-44m79` | 0.0006 | 0.0087 | 5.4 MiB | 6.3 MiB |
| `web-648b4767dd-6n8tj` | 0.0001 | 0.0001 | 18.7 MiB | 18.5 MiB |
| `web-648b4767dd-jwk7q` | 0.0001 | 0.0001 | 18.6 MiB | 18.4 MiB |

#### 结论

结果与预期一致：请求速率随负载阶段升降，约 10% 的 409 冲突在 HTTP 指标和业务计数器中都可见，P95 在 10 ms 左右，请求量和 CPU、内存增量均匀落在 3 个副本上。

### 5.3 实验 B：Kubernetes 工作负载

#### 目的与步骤

用 kube-state-metrics 指标观察 Lab 2 的工作负载，并与 `kubectl get` 的输出对照：

1. 17:13:59 对照 Deployment、StatefulSet、DaemonSet 和节点数；
2. 17:14:08 通过 `POST /api/reports` 手动触发一次报告 Job；
3. 等待 CronJob `venue-report` 在 17:16:00 调度一次；
4. 每一步用 PromQL 查询对应指标。

#### 期望副本与可用副本

各类工作负载的副本数和节点数均与 kube-state-metrics 指标一致。DaemonSet 的期望 Pod 数 1 等于节点数 1，每个节点运行一个 Fluent Bit。

| 对象 | kubectl | 指标 | 一致 |
| ---- | ------- | ---- | ---- |
| Deployment `api` | READY 3/3，AVAILABLE 3 | 期望 3，可用 3 | 是 |
| Deployment `web` | READY 2/2，AVAILABLE 2 | 期望 2，可用 2 | 是 |
| StatefulSet `postgres` | READY 1/1 | 期望 1，就绪 1 | 是 |
| DaemonSet `fluent-bit` | DESIRED 1，READY 1 | 期望 1，就绪 1 | 是 |
| 节点数 | 1 个节点 `minikube` | `count(kube_node_info)` = 1 | 是 |

原始对照输出节选自 `11-workloads-a-kubectl-and-promql.txt`（kube-state-metrics 的目标标签已省略）：

```text
$ kubectl -n venue-booking get deploy,sts,ds,job,cronjob -o wide
NAME                  READY   UP-TO-DATE   AVAILABLE   AGE   CONTAINERS   IMAGES
deployment.apps/api   3/3     3            3           98m   api          venue-booking/api:3.0.1 ……
deployment.apps/web   2/2     2            2           98m   web          venue-booking/frontend:3.0.1 ……

NAME                        READY   AGE   CONTAINERS   IMAGES
statefulset.apps/postgres   1/1     98m   postgres     postgres:18.7-alpine3.24

NAME                        DESIRED   CURRENT   READY   UP-TO-DATE   AVAILABLE   NODE SELECTOR            AGE ……
daemonset.apps/fluent-bit   1         1         1       1            1           kubernetes.io/os=linux   98m ……
……
$ kubectl get nodes
NAME       STATUS   ROLES           AGE   VERSION
minikube   Ready    control-plane   99m   v1.37.0

$ promql: kube_deployment_spec_replicas{namespace="venue-booking"}
{__name__=kube_deployment_spec_replicas,deployment=web} 2
{__name__=kube_deployment_spec_replicas,deployment=api} 3
$ promql: kube_deployment_status_replicas_available{namespace="venue-booking"}
{__name__=kube_deployment_status_replicas_available,deployment=web} 2
{__name__=kube_deployment_status_replicas_available,deployment=api} 3
$ promql: kube_statefulset_replicas{namespace="venue-booking"}
{__name__=kube_statefulset_replicas,statefulset=postgres} 1
$ promql: kube_statefulset_status_replicas_ready{namespace="venue-booking"}
{__name__=kube_statefulset_status_replicas_ready,statefulset=postgres} 1
$ promql: kube_daemonset_status_desired_number_scheduled{namespace="venue-booking"}
{__name__=kube_daemonset_status_desired_number_scheduled,daemonset=fluent-bit} 1
$ promql: kube_daemonset_status_number_ready{namespace="venue-booking"}
{__name__=kube_daemonset_status_number_ready,daemonset=fluent-bit} 1
$ promql: count(kube_node_info)
{} 1
```

![实验 B 中 Deployment 的期望副本数与可用副本数](report-assets/lab3-14-b-explore-replicas.png)

图 9 Grafana Explore，查询 A 为 `kube_deployment_spec_replicas{namespace="venue-booking"}`，查询 B 为 `kube_deployment_status_replicas_available{namespace="venue-booking"}`，时间范围 17:13:00 至 17:18:00。`api` 的期望和可用副本数都是 3，`web` 都是 2，两组曲线分别重合。

#### 手动报告 Job

该 Job 于 17:14:08 开始，17:14:11 完成，用时 3 秒。指标中的开始时刻 1797498848 与完成时刻 1797498851 换算为东八区正是 17:14:08 和 17:14:11；`kube_job_complete` 为 1，`kube_job_failed` 没有值，与 kubectl 的 `Complete 1/1` 一致。以下节选自 `12-workloads-b-manual-report-job.txt`：

```text
$ MSYS_NO_PATHCONV=1 kubectl -n venue-booking exec deploy/web -- wget -qS -O- --header 'Content-Type: application/json' --post-data '{"from":"2026-12-10","to":"2026-12-17"}' http://web:8080/api/reports
{"id":51,"trigger":"manual","from":"2026-12-10","to":"2026-12-17","status":"pending","jobName":"venue-report-manual-51-9471e",……}  HTTP/1.1 202 Accepted
……
$ kubectl -n venue-booking get job venue-report-manual-51-9471e -o wide
NAME                           STATUS     COMPLETIONS   DURATION   AGE   ……
venue-report-manual-51-9471e   Complete   1/1           3s         37s   ……

$ kubectl -n venue-booking get job venue-report-manual-51-9471e -o jsonpath='start={.status.startTime} completion={.status.completionTime}{"\n"}'
start=2026-12-17T09:14:08Z completion=2026-12-17T09:14:11Z

$ kubectl -n venue-booking logs job/venue-report-manual-51-9471e | tail -5
Report 51: succeeded

# 17:14:45 查询
$ promql: kube_job_status_start_time{job_name="venue-report-manual-51-9471e"}
{__name__=kube_job_status_start_time,job_name=venue-report-manual-51-9471e} 1797498848
$ promql: kube_job_status_completion_time{job_name="venue-report-manual-51-9471e"}
{__name__=kube_job_status_completion_time,job_name=venue-report-manual-51-9471e} 1797498851
$ promql: kube_job_complete{job_name="venue-report-manual-51-9471e",condition="true"}
{__name__=kube_job_complete,condition=true,job_name=venue-report-manual-51-9471e} 1
$ promql: kube_job_failed{job_name="venue-report-manual-51-9471e",condition="true"}
(empty)
```

#### CronJob 调度

CronJob 在 17:16:00（1797498960）调度，生成 Job `venue-report-29958316`，17:16:03 完成；下一次调度时刻 1797499080 即 17:18:00，符合 `*/2` 的周期。kubectl 与指标的调度时刻、成功时刻和 Job 状态全部一致。以下节选自 `13-workloads-c-cronjob-run.txt`：

```text
$ kubectl -n venue-booking get cronjob venue-report -o jsonpath='lastScheduleTime={.status.lastScheduleTime} lastSuccessfulTime={.status.lastSuccessfulTime}{"\n"}'
lastScheduleTime=2026-12-17T09:16:00Z lastSuccessfulTime=2026-12-17T09:16:03Z

$ kubectl -n venue-booking get jobs --sort-by=.metadata.creationTimestamp
NAME                           STATUS     COMPLETIONS   DURATION   AGE
venue-report-29958312          Complete   1/1           3s         4m43s
venue-report-29958314          Complete   1/1           3s         2m43s
venue-report-manual-51-9471e   Complete   1/1           3s         2m35s
venue-report-29958316          Complete   1/1           3s         43s

$ promql: kube_cronjob_status_last_schedule_time{cronjob="venue-report"}
{__name__=kube_cronjob_status_last_schedule_time,cronjob=venue-report} 1797498960
$ promql: kube_cronjob_status_last_successful_time{cronjob="venue-report"}
{__name__=kube_cronjob_status_last_successful_time,cronjob=venue-report} 1797498963
$ promql: kube_job_complete{job_name="venue-report-29958316",condition="true"}
{__name__=kube_job_complete,condition=true,job_name=venue-report-29958316} 1
$ promql: kube_cronjob_next_schedule_time{cronjob="venue-report"}
{__name__=kube_cronjob_next_schedule_time,cronjob=venue-report} 1797499080
```

![实验 B 的工作负载与后台任务](report-assets/lab3-05-b-workloads-jobs.png)

图 10 实验 B 的 Workloads 与 Background jobs 两行，时间范围 17:13:00 至 17:18:00。

- Report Jobs 面板中，“Succeeded (last 5 min)”在 17:14 之后多出手动 Job 这一次；“Failed (last 5 min)”为 0。
- CronJob 在 17:16:00 调度，17:16:03 成功。由于采样间隔是 15 秒，CronJob age 面板的两条曲线在下一个采样点一起下降，分别约为 15 秒和 12 秒，随后线性增长，下一次调度前接近 120 秒的虚线。

#### 结论

所有对照项的指标都与 `kubectl get` 输出一致。kube-state-metrics 每 15 秒被抓取一次，运行 3 秒的 Job 短于抓取间隔，因此在面板上体现为“最近 5 分钟成功次数”的变化，不会形成一段 Active 曲线。

### 5.4 实验 C1：负载中删除一个 API Pod

#### 目的与步骤

实验观察删除单个 API Pod 时，可用副本数、抓取目标、各 Pod 请求分布和错误的变化。负载 Job 于 17:18:37 启动，进入平台期并稳定后，删除一个 API Pod：

```text
$ date; kubectl -n venue-booking delete pod api-754f995cc7-dw74f --wait=false
T_inject 17:21:15 1797499275
pod "api-754f995cc7-dw74f" deleted from venue-booking namespace

$ kubectl -n venue-booking get pods -w --no-headers   # 行首时间戳由记录脚本添加，只保留 api 行
17:21:15 api-754f995cc7-dw74f                 1/1   Terminating         0     18m
17:21:15 api-754f995cc7-h7rts                 0/1   Pending             0     0s
17:21:15 api-754f995cc7-h7rts                 0/1   ContainerCreating   0     0s
17:21:16 api-754f995cc7-h7rts                 0/1   Running             0     1s
17:21:18 api-754f995cc7-h7rts                 1/1   Running             0     3s
```

实验期间，记录脚本每 15 秒查询一次 Prometheus，记录可用副本数、`up==1` 的目标数、总速率、各 Pod 速率、P95 和告警（`14-fault-c1-api-pod-delete.txt`，节选）：

```text
17:21:08 1797499268 avail=3 ready=3 pgReady=1 upTargets1=3 … rate=29.9 5xxRatio=NaN p95=9.7ms pods[rfc4z=9.2 dw74f=10.3 vtbm8=10.4] alerts=-
17:21:23 1797499283 avail=3 ready=3 pgReady=1 upTargets1=4 … rate=28.6 5xxRatio=NaN p95=9.8ms pods[rfc4z=9.8 dw74f=8.8 vtbm8=10.0] alerts=-
17:21:38 1797499298 avail=3 ready=3 pgReady=1 upTargets1=3 … rate=30.5 5xxRatio=NaN p95=9.8ms pods[rfc4z=10.2 dw74f=6.7 vtbm8=10.3 h7rts=3.2] alerts=-
17:21:53 1797499313 avail=3 ready=3 pgReady=1 upTargets1=3 … rate=25.9 5xxRatio=NaN p95=9.9ms pods[rfc4z=10.3 vtbm8=10.0 h7rts=5.5] alerts=-
17:22:08 1797499328 avail=3 ready=3 pgReady=1 upTargets1=3 … rate=28.3 5xxRatio=NaN p95=9.8ms pods[rfc4z=10.0 vtbm8=10.3 h7rts=7.9] alerts=-
17:22:23 1797499343 avail=3 ready=3 pgReady=1 upTargets1=3 … rate=29.4 5xxRatio=NaN p95=9.8ms pods[rfc4z=10.1 vtbm8=9.6 h7rts=9.6] alerts=-
17:22:38 1797499358 avail=3 ready=3 pgReady=1 upTargets1=3 … rate=29.6 5xxRatio=NaN p95=9.8ms pods[rfc4z=9.6 vtbm8=9.7 h7rts=10.2] alerts=-

ALERT transitions seen by the poller during C1 (whole run):
(none)
```

其中 `5xxRatio=NaN` 表示还没有任何 5xx 序列，比例无法计算。运行结束时直接查询原始 5xx 计数器，结果为空，k6 也记录 13268 个请求中 0 个失败。

#### 时间线

| 事件 | 时间 | 依据 |
| ---- | ---- | ---- |
| 负载开始 | 17:18:37 | k6 Job 开始时间 |
| 基线 | 17:20:23 至 17:21:08 | 可用 3，目标 3，总速率约 29 req/s，各 Pod 9.1 至 10.5 req/s，P95 9.7 至 9.9 ms，无 5xx，无告警 |
| 故障注入：删除 `api-754f995cc7-dw74f` | 17:21:15 | `kubectl delete pod` |
| 替代 Pod `api-754f995cc7-h7rts` 就绪 | 17:21:18 | `get pods -w`，删除后 3 秒 |
| 指标中首次出现异常 | 17:21:23 | `count(up==1)` 为 4：旧目标尚未消失，新目标已被抓取 |
| 新 Pod 首次出现在 `up` 中 | 17:21:30 采样点 | `up` 范围查询（步长 15 秒，17:21:23 之后的第一个采样点） |
| 目标数回到 3，旧 Pod 的请求速率消失 | 17:21:38 至 17:21:53 | 记录脚本 |
| 恢复操作 | 无需人工操作 | Deployment 所属的 ReplicaSet 自动创建替代 Pod |
| 指标恢复正常 | 17:22:38 | 3 个 Pod 各 9.6 至 10.2 req/s |
| 负载结束 | 17:26:41 | k6 Job 完成时间 |

![实验 C1 的工作负载与请求](report-assets/lab3-06-c1-workloads.png)

图 11 实验 C1 的 Workloads 与 Traffic 两行，时间范围 17:18:00 至 17:29:00。

![实验 C1 的抓取目标数与可用副本数](report-assets/lab3-15-c1-explore-targets.png)

图 12 Grafana Explore，查询 A 为 `count(up{namespace="venue-booking",service="api"}==1)`，查询 B 为 `kube_deployment_status_replicas_available{namespace="venue-booking",deployment="api"}`，时间范围 17:20:30 至 17:24:30。两条曲线在每个 15 秒采样点上都是 3，互相重合；记录脚本在 17:21:23 读到的 4 个目标落在两个采样点之间。

#### 分析

- 请求分布：Request rate by pod 面板中，`dw74f` 的曲线在 17:21:15 之后下降并消失，`h7rts` 在 17:21:38 的记录中首次出现，在约 1 分钟内从 3.2 升至 10.2 req/s，接替了被删除的 Pod。新 Pod 曲线的上升斜坡由 `[1m]` 窗口引起，因为它的计数器从 0 开始累加，满 1 分钟后计算出的速率才完整。
- 总速率：17:21:53 的记录中总速率短暂降至 25.9 req/s，其余时刻在 28 至 30.5 req/s 之间。k6 没有失败的请求，这次回落可能来自窗口计算：旧序列停止增长、新序列刚开始计数，两者在这个 1 分钟窗口内都只有部分样本。
- 可用副本数：按 15 秒的抓取分辨率，17:20:30 至 17:23:00 的范围查询中 `kube_deployment_status_replicas_available` 和 `…_ready` 始终为 3。节点上已有镜像，替代 Pod 仅用 3 秒就绪，短于 kube-state-metrics 的 15 秒抓取间隔，因此面板上看不到副本数下降，`for: 15s` 的 ApiUnderReplicated 也没有触发。这符合设计时的预期：当替换速度快于单次抓取时，副本数告警不能保证触发。
- 抓取目标：ServiceMonitor 跟随端点自动加入新 Pod、移除旧 Pod，不需要修改配置。
- 错误：整个过程没有 5xx 序列。k6 共发出 13268 个请求，0 失败，P95 11.01 ms，最大 660.5 ms。被删除的 Pod 收到 SIGTERM 后，`server.ts` 中的 `server.close` 停止接收新连接并等待进行中的请求结束。端点移除与 SIGTERM 是异步进行的，API 也没有设置 preStop 延迟，删除瞬间新建的连接仍可能被拒绝，本次没有出现这种情况。

```text
# 14-fault-c1-api-pod-delete.txt，k6 摘要（节选）
    http_req_duration..............: avg=6.13ms min=982.3µs med=5.77ms max=660.5ms p(90)=9.38ms p(95)=11.01ms
    http_req_failed................: 0.00%  0 out of 13268
```

17:22:53 至 17:24:23 之间，全局 P95 升至 13.7 至 20.6 ms，17:24:38 回到 9.7 ms。这次波动出现在替代 Pod 稳定之后，本组没有查明原因。

结论：删除一个 API Pod 时没有观察到客户端请求失败。监控上可以看到抓取目标短暂变为 4 个以及请求在 Pod 间的交接；副本数下降短于抓取间隔，指标没有记录到。

### 5.5 实验 C2：负载中数据库不可用

#### 目的与步骤

实验观察依赖服务不可用时的 5xx、请求速率、响应时间、就绪副本数和恢复时间，并检验告警。负载 Job 于 17:31:46 启动，平台期稳定后执行缩容与恢复：

```text
$ kubectl -n venue-booking delete job --field-selector status.successful=0   # 实验前清理失败的 Job
No resources found

$ kubectl -n venue-booking scale sts/postgres --replicas=0   # at 17:34:25
statefulset.apps/postgres scaled

$ kubectl -n venue-booking scale sts/postgres --replicas=1   # at 17:37:31 (T_recover)
statefulset.apps/postgres scaled
```

第一条清理命令当时没有找到 Job。`status.successful=0` 也会匹配刚启动、尚未完成的 Job，更稳妥的做法是先确认 Job 的 `Failed` 条件，再按名称删除，`README.md` 中的步骤也是先用 `kubectl get jobs` 查看再删除。

缩容与扩容两次操作相隔 186 秒（17:34:25 至 17:37:31），`postgres-0` 在 17:37:34 重新就绪，数据库实际不可用约 189 秒。恢复后，于 17:38:54 按名称删除了停机期间失败的报告 Job。

```text
# 15-fault-c2-postgres-scale-zero.txt，带时间戳的 Pod 状态（节选）
17:34:25 postgres-0                           1/1   Terminating         0     119m
17:34:25 postgres-0                           0/1   Completed           0     119m
17:34:38 api-754f995cc7-vtbm8                 0/1   Running             0     32m
17:34:39 api-754f995cc7-h7rts                 0/1   Running             0     13m
17:34:39 api-754f995cc7-rfc4z                 0/1   Running             0     32m
17:37:31 postgres-0                           0/1   Pending             0     0s
17:37:34 postgres-0                           1/1   Running             0     2s
17:37:35 api-754f995cc7-rfc4z                 1/1   Running             0     35m
17:37:40 api-754f995cc7-h7rts                 1/1   Running             0     16m
17:37:41 api-754f995cc7-vtbm8                 1/1   Running             0     35m
```

停机期间 API Pod 没有重启（RESTARTS 始终为 0），只是变为未就绪。就绪探针 `/api/health` 执行 `select 1`，数据库不可用时探针先超时，随后返回 503：

```text
# 同一文件，kubectl get events（节选）
Warning   Unhealthy   pod/api-754f995cc7-h7rts   Readiness probe failed: Get "http://10.244.0.93:3000/api/health": context deadline exceeded (Client.Timeout exceeded while awaiting headers)
……
Warning   Unhealthy   pod/api-754f995cc7-h7rts   Readiness probe failed: HTTP probe failed with statuscode: 503
```

#### 时间线

| 事件 | 时间 | 依据 |
| ---- | ---- | ---- |
| 负载开始 | 17:31:46 | k6 Job |
| 基线 | 17:33:02 至 17:34:17 | 就绪 3/3，postgres 1，约 29 req/s，P95 9.6 至 12.4 ms，没有 5xx 序列，3 个目标 `UP`，无告警 |
| 故障注入：`postgres` 缩容到 0 | 17:34:25 | `kubectl scale` |
| k6 首次出现超时 | 17:34:30 | k6 日志 |
| 指标中首次出现异常 | 17:34:30 采样点 | `kube_statefulset_status_replicas_ready{statefulset="postgres"}` 为 0 |
| 3 个 API Pod 变为未就绪 | 17:34:38 至 17:34:39 | `get pods -w` |
| k6 首次出现连接被拒 | 17:34:40 | k6 日志 |
| API 就绪、可用副本数为 0 | 17:34:45 采样点 | kube-state-metrics |
| 5xx 累计值首次出现 | 17:35:00 采样点 | `/venues` 500 为 18，`/reservations` 500 为 9，此后不变 |
| 请求速率降到 0 | 17:35:30 采样点 | 17:34:45 起依次为 21.5、12.1、1.8、0.0 req/s |
| 恢复操作：`postgres` 扩容到 1 | 17:37:31 | `kubectl scale` |
| `postgres-0` 就绪；API Pod 就绪 | 17:37:34；17:37:35 至 17:37:41 | `get pods -w` |
| 就绪副本数回到 3 | 17:37:45 采样点 | kube-state-metrics |
| 请求速率恢复 | 17:38:00 采样点 11.0 req/s，17:38:30 采样点 30.4 req/s | 范围查询 |
| 停机相关告警全部消失 | 17:38:00 采样点 | ALERTS |
| 删除失败的报告 Job | 17:38:54 | `kubectl delete job` |
| ReportJobFailed 消失 | 17:39:15 采样点 | ALERTS |
| 负载结束 | 17:39:48 | k6 Job（因阈值未通过记为 Failed，属预期） |

![实验 C2 的请求与工作负载](report-assets/lab3-07-c2-dashboard.png)

图 13 实验 C2 的 Traffic 与 Workloads 两行，时间范围 17:31:00 至 17:43:00。

```text
# 15-fault-c2-postgres-scale-zero.txt，范围查询，步长 15 s（节选）
$ promql: kube_statefulset_status_replicas_ready{statefulset="postgres"}
… 17:34:15=1.00 17:34:30=0.00 17:34:45=0.00 …… 17:37:30=0.00 17:37:45=1.00 …
$ promql: kube_deployment_status_replicas_ready{deployment="api"}
… 17:34:30=3.00 17:34:45=0.00 17:35:00=0.00 …… 17:37:30=0.00 17:37:45=3.00 …
$ promql: count(up{namespace="venue-booking",service="api"}==1)
{} 17:33:00=3.00 …… 17:34:45=3.00 17:35:00=3.00 …… 17:37:30=3.00 17:37:45=3.00 ……
$ promql: sum(rate(http_server_request_duration_count{namespace="venue-booking",service="api"}[1m]))
{} … 17:34:30=29.47 17:34:45=21.47 17:35:00=12.09 17:35:15=1.76 17:35:30=0.00 …… 17:37:45=0.00 17:38:00=10.98 17:38:15=20.80 17:38:30=30.44 …
$ promql: histogram_quantile(0.95, sum by(le)(rate(http_server_request_duration_bucket{namespace="venue-booking",service="api"}[1m])))
{} … 17:35:15=0.01 17:35:30=NaN …… 17:37:45=NaN 17:38:00=0.01 …
```

#### 5xx 为什么几乎看不到

整个实验中，服务端只记录到 27 个 500 响应（`/venues` 18 个，`/reservations` 9 个），都发生在数据库停止后的头几十秒。这两条序列此前从未出现，首次被抓取时数值就已经是 18 和 9，此后不再增长。`rate()` 只计算同一序列相邻样本之间的增量，第一个样本之前没有值可比，所以计算出的增量为 0；因此在有流量的时段，Responses by status 和 Error ratio 中的 5xx 曲线都是 0，`ApiHigh5xx` 也从未进入 pending。17:35:30 之后不再有请求完成：Responses by status 的各条曲线为 0 req/s；Error ratio 的分母带 `> 1` 条件，总速率不超过 1 req/s 时不出点，面板上是空白；下面不带该条件的诊断查询直接相除，得到 0/0，即 NaN。只有直接查询原始计数器（图 14），才能看到这 27 个错误：

```text
# 同一文件，原始 5xx 计数器与 5xx 比例
$ promql: sum by (http_route, http_response_status_code) (http_server_request_duration_count{namespace="venue-booking",service="api",http_response_status_code=~"5.."})
{http_response_status_code=500,http_route=/reservations} 17:35:00=9.00 17:35:15=9.00 …… 17:42:30=9.00
{http_response_status_code=500,http_route=/venues} 17:35:00=18.00 17:35:15=18.00 …… 17:42:30=18.00

$ promql: sum(rate(…{…,http_response_status_code=~"5.."}[1m])) / sum(rate(…[1m]))
{} 17:35:15=0.00 17:35:30=NaN …… 17:37:45=NaN 17:38:00=0.00 ……
```

![实验 C2 的原始 5xx 计数器](report-assets/lab3-09-c2-5xx-raw.png)

图 14 Prometheus 图表：5xx 原始累计计数，时间范围 17:31:00 至 17:43:00（12 分钟，截止 17:43:00）。两条序列从 17:35 起分别停在 18 和 9。

客户端看到的失败远多于 27 个。k6 共发出 8159 个请求，失败 460 个（5.63%）：

```text
# 同一文件，k6 摘要与按类型统计的失败（节选）
    checks_failed......: 5.63%  460 out of 8158
    ✗ venues listed
      ↳  90% — ✓ 2306 / ✗ 232
    ✗ booking created
      ↳  91% — ✓ 2310 / ✗ 228
    http_req_failed................: 5.63%  460 out of 8159

total warnings: 454 = timeout 279 + connection refused 175; k6 http_req_failed 460, so 6 more were non-2xx/expected statuses (5xx)
17:34:30  timeout=45 refused=26
17:35:00  timeout=46 refused=30
……
17:37:00  timeout=46 refused=30
17:37:30  timeout=7 refused=4

time="2026-12-17T09:34:30Z" level=warning msg="Request Failed" error="Get \"http://api.venue-booking:3000/api/venues\": request timeout"
time="2026-12-17T09:34:40Z" level=warning msg="Request Failed" error="Post \"http://api.venue-booking:3000/api/reservations\": dial tcp 10.99.255.58:3000: connect: connection refused"
```

- 超时 279 个：从 17:34:30 开始出现（k6 的请求超时为 5 秒）。
- 连接被拒 175 个：从 17:34:40 开始出现，紧接在 17:34:38 至 17:34:39 三个 API Pod 变为未就绪之后。此时 Service `api` 失去全部可用端点，kube-proxy 直接拒绝发往该 Service 的连接，这类请求没有到达 API 进程。
- 停机期间这两类失败一直并存，每 30 秒约有 45 个超时和 28 个连接被拒；最后一个 30 秒区间（17:37:30 起）还有 7 个超时和 4 个连接被拒。另有 6 个失败请求不在这两类警告中。
- 服务端共记录了 27 个 500。k6 没有逐请求保存状态码，服务端也没有逐请求的记录，两边的失败无法一一对应。

#### 抓取目标始终为 UP

整个实验期间，`count(up{…}==1)` 在每个采样点都是 3，Targets 接口也一直显示 3 up/3。指标端口 9464 由 exporter 的独立 HTTP 服务提供，不依赖数据库；同时 Operator 生成的抓取配置不按就绪状态过滤端点（第 3.5 节），未就绪的 Pod 仍被抓取。因此 Prometheus 继续看到 3 个正常目标，只是请求指标停止增长。如果改用只抓取就绪端点的配置，停机的这 3 分钟会成为数据空洞，前面的 27 个 500 也可能抓不到。

#### 告警

![实验 C2 中处于 firing 状态的告警](report-assets/lab3-08-c2-alerts-graph.png)

图 15 Prometheus 图表：`sum by (alertname) (ALERTS{alertstate="firing",alertname=~"Api.*|Postgres.*|ReportJob.*"})`，堆叠显示，时间范围 17:31:00 至 17:43:00（12 分钟，截止 17:43:00）。

告警状态取 `ALERTS` 序列中每种状态的首末采样点（15 秒一次，见 `15-fault-c2-postgres-scale-zero.txt` 中的告警状态变化部分）。表中是采样点的时间，不是告警状态实际变化的时刻：

| 告警 | pending | firing | 消失（第一个没有该告警的采样点） |
| ---- | ------- | ------ | -------------------------------- |
| PostgresUnavailable（for 30s） | 17:34:45 至 17:35:00 | 17:35:15 至 17:37:45 | 17:38:00 |
| ApiUnderReplicated（for 15s） | 17:35:00 | 17:35:15 至 17:37:45 | 17:38:00 |
| ApiUnavailable（for 30s） | 17:35:00 至 17:35:15 | 17:35:30 至 17:37:45 | 17:38:00 |
| ReportJobFailed（`venue-report-29958336`） | 17:37:30 | 17:37:45 至 17:39:00 | 17:39:15 |
| ApiHigh5xx | 从未进入 | 从未触发 | 无 |

- 数据库停止后 50 秒（17:35:15），PostgresUnavailable 和 ApiUnderReplicated 首次以 firing 状态被采样到，15 秒后 ApiUnavailable 也是如此。按 `activeAt`（17:34:34.67 和 17:34:49.67）加上各自的 `for` 时长推算，前两条约在 17:35:05 满足 firing 条件。恢复操作 29 秒后的采样点（17:38:00）上，三条告警都已消失。
- ReportJobFailed：CronJob 在 17:36:00 按时创建了 Job `venue-report-29958336`。数据库不可用时，Headless Service `postgres` 没有端点，DNS 查询以临时失败结束，工作进程报 `getaddrinfo EAI_AGAIN postgres` 后失败。该 Job 在数据库恢复之前即结束为 Failed（告警表达式在 17:37:19 成立），告警在 17:37:45 的采样点已处于 firing，因此图 15 中 17:37:45 前后有 4 条告警同时 firing。17:38:54 删除失败的 Job 后，告警随之消失。
- ApiHigh5xx 没有触发，原因见上文：27 个 500 都在首次抓取之前产生，`rate()` 看不到增量，之后也没有完成的请求，这条告警在本实验中没有起作用。
- kube-prometheus-stack 自带的 KubePodNotReady（3 个 Pod）、KubeDeploymentReplicasMismatch（17:35:00 至 17:37:45）和 KubeJobFailed（17:37:30 至 17:39:00）只进入了 pending，故障持续时间短于它们的 `for` 时长，未触发。

```text
# 同一文件，失败的报告 Job：Job 状态与容器日志（节选）
Start Time:                  Thu, 17 Dec 2026 17:36:00 +0800
Pods Statuses:               0 Active (0 Ready) / 0 Succeeded / 1 Failed
  Warning  BackoffLimitExceeded  103s   job-controller  Job has reached the specified backoff limit
  cause: Error: getaddrinfo EAI_AGAIN postgres
……
failed job deleted 17:38:54 1797500334
job.batch "venue-report-29958336" deleted from venue-booking namespace
```

#### 结论

- 与预期一致：数据库停止后，API 就绪副本数在 20 秒内降到 0，请求速率在约 1 分钟内降到 0；三条停机告警在故障后 50 至 65 秒的采样点上已处于 firing；恢复后 API Pod 在 4 至 10 秒内重新就绪，请求速率在 1 分钟内回到约 30 req/s，告警自动消失。API Pod 没有重启，这是 Lab 2 中把存活探针设为 `tcpSocket` 的结果。
- 与预期不同：5xx 比例和 ApiHigh5xx 没有反映这次故障。服务端只有 27 个 500，且都在新序列的第一个样本之前；客户端记录了 460 个失败（279 个超时、175 个连接被拒、6 个其他失败），与服务端的 27 个 500 无法逐个对应。本次故障的主要信号来自工作负载指标（就绪副本数）和请求速率骤降。
- 恢复：数据库由人工扩容恢复，API 在就绪探针通过后自动重新加入 Service；失败的报告 Job 需要人工删除，告警才会提前消失（否则要等到 Job 开始 15 分钟后，告警才因规则中的时间条件消失）。

### 5.6 实验后的系统状态

实验结束后（17:43:46 起记录于 `16-final-health-check.txt`，以下为节选），所有 Pod 运行正常且重启次数为 0，通过前端创建和取消预约成功，3 个抓取目标 `UP`，没有本组告警处于 pending 或 firing，集群中除 Watchdog 外没有触发中的告警：

```text
$ kubectl -n venue-booking get deploy,sts,job
NAME                  READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/api   3/3     3            3           128m
deployment.apps/web   2/2     2            2           128m

NAME                        READY   AGE
statefulset.apps/postgres   1/1     128m
……
$ POST /api/reservations (body: {"venueId":1,"bookerName":"health-check",……})
  HTTP/1.1 201 Created
  ……
  x-served-by: api-754f995cc7-rfc4z

$ promql: count(up{namespace="venue-booking",service="api"}==1)
{} 3

$ /api/v1/alerts, namespace/team venue-booking:
none (no venue-booking alert pending or firing)
```

## 6. 总结与反思

### 6.1 Dashboard 能回答和不能回答的问题

能回答：

- 有多少请求、落在哪个 Pod 上、各状态码各占多少，以及 409 冲突是否在正常比例内（实验 A：约 10%）。
- 各接口的 P95 耗时和读写接口之间的差别（`GET /venues` 约 2.4 ms，`POST /reservations` 约 15.5 ms）。
- 预约业务量：创建、冲突和取消的速率，累计值与 k6 完全一致。
- 各工作负载是否达到期望副本数，哪个组件先失去就绪状态（实验 C2：`postgres` 先于 `api`）。
- 报告任务是否按周期运行、最近是否失败。

回答不了：

- 客户端遇到的失败。实验 C2 中 k6 记录了 460 个失败请求，服务端指标只有 27 个 500，只有 k6 的结果能说明用户受到的影响。
- 错误的原因。指标只给出 27 个 500 和对应路由，看不出具体是哪个异常；报告 Job 失败的原因 `EAI_AGAIN` 也只能从 Job 的容器日志中看到。
- 首次出现的错误序列。`rate()` 不会计入新序列的第一个样本，突发的少量错误可能在错误比例和告警中完全消失。
- 数据库内部状态（连接数、锁等待、慢查询），因为本组没有部署 PostgreSQL exporter。
- 单个请求的耗时花在哪一段（数据库、锁、网络）。

### 6.2 日志和追踪能补充什么

- 日志：API 对 `/api/health` 以外的每个请求输出一行 `方法 路径 状态码 总耗时 X-Served-By`，遇到非预期错误时输出完整异常（`app.ts` 的 `onError`）。Lab 2 的 Fluent Bit DaemonSet 已在采集这些日志，但只打印到自身标准输出，没有保存到可查询的后端。实验 C2 中，日志能查到 27 个 500 的具体异常和所在 Pod，以及每个请求的总耗时；数据库等待时间需要另外埋点才能看到。报告 Job 的失败原因也在日志中。如果把 Fluent Bit 的输出接入 Loki 等后端，在 Grafana 中把日志与指标按时间对照，就能从“5xx 计数在 17:35 跳到 27”直接查到对应的错误日志。
- 追踪：本组没有接入追踪（`@hono/otel` 中设置了 `disableTracing: true`）。追踪能把一次请求拆成 HTTP 处理、数据库连接、SQL 执行等时间段，从而看清实验 A 中 `POST /reservations` 比 `GET /venues` 慢在哪一环节，以及实验 C1 中 17:22:53 至 17:24:23 的 P95 上升来自哪一段。

### 6.3 最有用的面板

本组认为最有用的是 Replicas desired vs available。

- 不依赖流量。实验 C2 中请求速率降到 0、Error ratio 面板没有数据点、5xx 告警没有触发，这个面板仍显示 `postgres` 在 17:34:30 先掉到 0，`api` 在 15 秒后跟着掉到 0，17:37:45 两者一起恢复，直接反映出故障的顺序和根源。
- 与 Lab 2 的资源设计一一对应，期望值用虚线画出，出现偏离时一眼就能看出。
- 实验 C1 也说明了它的局限：替换在 3 秒内完成，短于 15 秒的抓取间隔，面板上没有留下痕迹。

## 7. 小组分工与问题解决

### 7.1 小组成员与分工

表中为 `508fc68` 之后的 Lab 3 提交。所有提交都由同一个账号推送，表中按内容列出各成员负责的部分。

| 成员 | 学号 | 负责内容 | 提交 |
| ---- | ---- | -------- | ---- |
| 彭知书 | 23300660010 | API 指标：OpenTelemetry 接入、9464 端口的 exporter、oRPC 路由标签、属性白名单、业务计数器、延迟桶边界、指标集成测试 | `5e39092`、`c6fd580`、`a23b1c8`、`5f5f710`、`8174833` |
| 黄泓力 | 24340240003 | Grafana Dashboard：用 Foundation SDK 编写面板、配色与图例、`check-panels` 检查脚本、Dashboard 截图 | `c8405ad`、`1633a35`、`5b8313c`、`2a935de`、`3984470`、`b753592`、`b0241ca` |
| 郑皓名 | 23340240063 | Helm values、API 的 metrics 端口与 ServiceMonitor、PrometheusRule 与 promtool 测试、k6 负载脚本与 Job、实验执行与证据记录 | `40a1566`、`0e5c462`、`fc5f6f7`、`b039c75`、`c1fe22c`、`3ef9935`、`7e85eec`、`6480b85`、`da8c711`、`1d40c67`、`ababbc5`、`7b55926`、`1c05531`、`198abf2` |
| 共同 | | 依赖与 `package.json` 脚本；架构图；README；本报告 | `1a52af2`；`a5c5500`、`6b71b24`、`42fe0a4`、`994bb3b`、`ff601e3`、`893263e`、`13b9337`、`2e8470e`；`60bb3ea`、`b9e9337`；`e14302a` |

本组使用生成式 AI 辅助分析、编写代码和起草报告，所有配置、查询、实验结论和报告内容均由小组成员审阅并在集群上验证。

### 7.2 问题与解决过程

| 问题 | 原因 | 解决 |
| ---- | ---- | ---- |
| 首次 `helm upgrade --install`（带 `--wait`）失败，`helm history` 中修订 1 记为 `kps-grafana not ready … Progress deadline exceeded`（`17-environment-extra.txt`） | 安装期间网络中断，minikube 节点内的 DNS 解析失败，Grafana 和 Prometheus 的镜像一直拉不下来，`--wait` 超时（当时的 Pod 事件没有保存） | 在主机上 `docker pull` Grafana 13.3.1 和 Prometheus v3.16.0 的 distroless 镜像，用 `minikube image load` 装入节点，再执行同一条 `helm upgrade --install`，修订 2 成功 |
| 集群重建后第一次 CronJob 运行（`venue-report-29958216`）失败 | 启动竞态：API 还没执行完数据库迁移，报告任务找不到表。这是部署时在 Job 日志中看到的，日志没有保存 | 之后的运行正常。失败的 Job 最多保留 1 小时，安装告警规则前将其删除，避免 ReportJobFailed 一开始就触发 |
| `@hono/otel` 记录的路由全是 `/api/*` | oRPC 挂在一个 `app.use("/api/*")` 之后，Hono 不知道具体过程 | oRPC 的第一个拦截器把 `procedure["~orpc"].route.path` 写入上下文，`getRoute` 读取（第 3.2 节） |
| 直方图名称没有常见的 `_seconds` 后缀，按 `http_server_request_duration_seconds_*` 写的查询会没有数据 | Prometheus exporter 只给计数器加 `_total`，不加单位后缀 | 先在实际的 `/metrics` 输出中确认名称（`04-api-metrics-endpoint.txt`），再编写 PromQL |
| P95 曲线停在 4.75 ms、9.75 ms 这类固定值上 | 默认桶边界从 5 ms 开始，多数请求落在第一个或第二个桶内，`histogram_quantile` 只能在桶内线性插值 | View 中显式设置从 1 ms 起的桶边界，镜像升级为 3.0.1 |
| Report Jobs 面板统计的是保留下来的 Job 对象数 | CronJob 按历史上限保留 Job，计数与实际运行次数无关；失败的 Job 最多保留 1 小时，告警也会持续这么久 | 面板改为“正在运行”“最近 5 分钟成功”“最近 5 分钟失败”；ReportJobFailed 增加 15 分钟的时间条件 |
| k6 在请求失败时跳过 `sleep(1)` | 创建预约失败时脚本提前返回，故障期间 VU 会不停地发请求 | 失败分支也执行 `sleep(1)`，避免失败时无等待地连续重试 |
| 资源面板中混入 k6 的 Pod | k6 Job 最初运行在 `venue-booking` 命名空间 | k6 移到独立的命名空间 `venue-load`，通过 `api.venue-booking` 访问 Service |
| 图例被截断；5% 告警线画在预期的 409 曲线下方，看起来像 409 超标 | 图例模式随序列数量变化；阈值样式作用于整个面板 | 多序列面板改用表格图例，并加高 Workloads 行；阈值虚线只作用于 5xx 序列 |
| 首次出现的 5xx 不进入 `rate()` | 新序列的第一个样本已是累计值，之前没有样本可比 | 预先创建所有路由与状态码组合的序列代价太大，未做；证据中同时查询原始计数器，报告中说明这一限制（第 5.5 节）。业务计数器用 `add(0)` 预先创建，没有这个问题 |
| 关闭 Alertmanager 后，默认规则 `PrometheusNotConnectedToAlertmanagers` 持续触发 | 该规则检查 Prometheus 是否连接到 Alertmanager | 在 values 中通过 `defaultRules.disabled` 关闭这条规则 |
